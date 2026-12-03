import type { CandidateBatch, RoundBinding, RoundCandidate, RoundClock, RoundIdentity, RoundOperation } from './candidate-round-contract.ts'
import type { SpeedTestProgressReporter } from './contracts.ts'
import { runTimedOperation } from './round-timed-operation.ts'

export interface PhaseLimits {
  readonly deadlineMs: number
  readonly maxBytes: number
  // 适配器在收到数据块或回执时按累计字节回调；缺省表示调用方不需要实时读数。
  readonly onProgress?: SpeedTestProgressReporter
}

export interface MeasurementConnection {
  download: (limits: PhaseLimits) => RoundOperation<unknown>
  upload: (limits: PhaseLimits) => RoundOperation<unknown>
  close: () => void
}

export interface MeasurementAdapter {
  authorize: (candidate: RoundCandidate) => string | undefined
  open: (candidate: RoundCandidate, identity: RoundIdentity, limits: PhaseLimits) => MeasurementConnection
}

interface DirectionReading {
  readonly bytes: number
  readonly elapsedMs: number
  // 该方向是否因字节上限（Hub 下发的 budget）而结束：读数只是下限，真实能力可能更高。
  // 与时间窗长短无关；到点结束时为 false。
  readonly limited: boolean
}

type MeasurementOutcome
  = | { readonly kind: 'complete', readonly download: DirectionReading, readonly upload: DirectionReading }
    | { readonly kind: 'partial', readonly download: DirectionReading, readonly reason: 'timeout' | 'failed' | 'budget' }
    | { readonly kind: 'timeout' | 'failed' | 'cancelled' | 'unavailable' }

interface MeasurementInput {
  readonly batch: CandidateBatch
  readonly candidateId: string
  readonly clock: RoundClock
  readonly adapterFor: (id: string) => MeasurementAdapter | undefined
  readonly isCurrent?: () => boolean
  readonly onDownload?: (reading: DirectionReading) => void
  // 方向在前，适配器只报本方向的累计量；实时读数不参与 outcome 里的方向读数。
  readonly onProgress?: (direction: 'download' | 'upload', bytes: number, elapsedMs: number) => void
}

// 适配器在自己的截止时间（limits.deadlineMs）用已观测字节结算一个方向；宿主回调可能晚于
// 定时器，这层兜底只用于避免回调永不到来时把整轮卡住，不参与任何读数。
const HOST_SETTLE_GRACE_MS = 250

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readDirection(
  fact: unknown,
  direction: 'download' | 'upload',
  identity: RoundBinding,
  maxBytes: number,
  maxElapsedMs: number,
): DirectionReading | undefined {
  if (!record(fact) || fact.snapshotVersion !== identity.snapshotVersion
    || fact.endpointFingerprint !== identity.endpointFingerprint || fact.measurementRound !== identity.measurementRound
    || fact.direction !== direction || fact.validEnd !== true) {
    return
  }
  if (direction === 'upload' && fact.ackRound !== identity.measurementRound) {
    return
  }
  const bytes = direction === 'download' ? fact.effectiveBytes : fact.serverReceivedBytes
  const { elapsedMs } = fact
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes
    || typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || elapsedMs > maxElapsedMs) {
    return
  }
  return { bytes, elapsedMs, limited: bytes === maxBytes }
}

export function measureCandidate(input: MeasurementInput): RoundOperation<MeasurementOutcome> {
  const { batch, candidateId, clock, adapterFor } = input
  let cancelled = false
  const isCurrent = () => !cancelled && (input.isCurrent?.() ?? true)
  let connection: MeasurementConnection | undefined
  let stopPhase: (() => void) | undefined
  const close = () => {
    const active = connection
    connection = undefined
    try {
      active?.close()
    }
    catch {
      // 宿主释放异常不能把已封存的轮次变回运行态。
    }
  }

  const run = async (): Promise<MeasurementOutcome> => {
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    if (clock.now() >= batch.deadlineMs) {
      return { kind: 'timeout' }
    }
    const candidate = batch.candidates.find(entry => entry.id === candidateId)
    const adapter = candidate && adapterFor(candidate.adapterId)
    const endpointFingerprint = candidate && adapter?.authorize(candidate)
    if (!candidate || !adapter || !endpointFingerprint) {
      return { kind: 'unavailable' }
    }
    const identity: RoundIdentity = Object.freeze({
      snapshotVersion: batch.snapshotVersion,
      measurementRound: batch.measurementRound,
      endpointFingerprint,
      // 本轮的下载源随 identity 下达：适配器只按收到的 URL 下载，不参与同源检查，也不回退。
      download: batch.download,
    })
    const { budget } = candidate
    const totalBytes = budget.totalMaxBytes

    const phase = async (direction: 'download' | 'upload', maxMs: number, maxBytes: number) => {
      const startedMs = clock.now()
      const deadlineMs = Math.min(batch.deadlineMs, startedMs + maxMs)
      const limits = Object.freeze({
        deadlineMs,
        maxBytes,
        // 始终提供上报入口：本层没有实时消费方时由这一层丢弃，适配器不需要知道自己是不是被观察。
        onProgress: (bytes: number, elapsedMs: number) => input.onProgress?.(direction, bytes, elapsedMs),
      })
      const operation = runTimedOperation(clock, deadlineMs + HOST_SETTLE_GRACE_MS, () => {
        if (!isCurrent()) {
          throw new Error('inactive round')
        }
        const active = connection ?? adapter.open(candidate, identity, limits)
        connection = active
        if (!isCurrent() || clock.now() >= deadlineMs) {
          throw new Error('deadline')
        }
        return active[direction](limits)
      })
      stopPhase = operation.cancel
      const outcome = await operation.result
      stopPhase = undefined
      if (!isCurrent()) {
        return { kind: 'cancelled' } as const
      }
      // 到点结束也是有效样本：适配器用窗口内已收字节结算，这里不再把 now >= deadlineMs 判成超时。
      if (outcome.kind !== 'received') {
        // 适配器在截止前就拒绝 = 真的失败；到点仍一个字节都没拿到 = 无响应（timeout）。
        return outcome.kind === 'failed' && clock.now() >= deadlineMs ? { kind: 'timeout' } as const : outcome
      }
      const reading = readDirection(outcome.value, direction, identity, maxBytes, clock.now() - startedMs)
      return reading ? { kind: 'valid' as const, reading } : { kind: 'failed' as const }
    }

    const download = await phase('download', budget.downloadMaxMs, Math.min(totalBytes, budget.downloadMaxBytes))
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    if (download.kind !== 'valid') {
      return download
    }
    input.onDownload?.(download.reading)
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    const uploadMax = Math.min(totalBytes - download.reading.bytes, budget.uploadMaxBytes)
    if (uploadMax <= 0 || clock.now() >= batch.deadlineMs) {
      return { kind: 'partial', download: download.reading, reason: uploadMax <= 0 ? 'budget' : 'timeout' }
    }
    const upload = await phase('upload', budget.uploadMaxMs, uploadMax)
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    if (upload.kind === 'valid' && clock.now() < batch.deadlineMs) {
      return { kind: 'complete', download: download.reading, upload: upload.reading }
    }
    return { kind: 'partial', download: download.reading, reason: upload.kind === 'failed' ? 'failed' : 'timeout' }
  }

  return {
    result: run().catch((): MeasurementOutcome => ({ kind: 'failed' })).then((outcome): MeasurementOutcome => {
      close()
      return isCurrent() ? outcome : { kind: 'cancelled' }
    }),
    cancel() {
      cancelled = true
      stopPhase?.()
      close()
    },
  }
}
