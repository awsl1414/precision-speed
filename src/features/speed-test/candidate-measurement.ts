import type { CandidateBatch, RoundBinding, RoundCandidate, RoundClock, RoundIdentity, RoundOperation } from './candidate-round-contract.ts'
import type { SpeedTestProgressReporter, SpeedTestTransferReporter } from './contracts.ts'
import { CONFIGURED_WARMUP_MS, WARMUP_MIN_BUDGET_BYTES, WARMUP_MIN_MS, warmupCapBytes } from './candidate-round-contract.ts'
import { runTimedOperation } from './round-timed-operation.ts'

export interface PhaseLimits {
  readonly deadlineMs: number
  readonly maxBytes: number
  // 适配器在收到数据块或回执时按累计字节回调；缺省表示调用方不需要实时读数。
  readonly onProgress?: SpeedTestProgressReporter
  // 本方向是否有请求在途。宿主整段不回调分块时，它是「本方向仍在传输」的唯一信号；
  // 缺省表示调用方不关心。
  readonly onTransfer?: SpeedTestTransferReporter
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
  // 传输状态同样按方向补全：轮次层用它判定读数是否仍然有效，不能跨方向混用。
  readonly onTransfer?: (direction: 'download' | 'upload', transferring: boolean) => void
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
      // 本轮的下行安排随 identity 下达：直链模式取批次级地址，节点模式取本候选自己的。
      // 适配器只按收到的 URL 下载，不参与同源检查，也不回退。
      download: batch.download,
      ...(candidate.download ? { candidateDownload: candidate.download } : {}),
    })
    const { budget } = candidate
    const totalBytes = budget.totalMaxBytes

    // `maxBytes` 是这一阶段可用的字节额度；`directionBudget` 是该方向本轮的总预算。
    // 两者在预热之后不再相等：`limited` 表示「方向总预算耗尽」，必须按后者判定，
    // 否则预热过的方向会把自己的剩余额度当成上限，把「预算受限」误报成「刚好用完」。
    const phase = async (direction: 'download' | 'upload', maxMs: number, maxBytes: number, directionBudget: number) => {
      const startedMs = clock.now()
      const deadlineMs = Math.min(batch.deadlineMs, startedMs + maxMs)
      const limits = Object.freeze({
        deadlineMs,
        maxBytes,
        // 始终提供上报入口：本层没有实时消费方时由这一层丢弃，适配器不需要知道自己是不是被观察。
        onProgress: (bytes: number, elapsedMs: number) => input.onProgress?.(direction, bytes, elapsedMs),
        onTransfer: (transferring: boolean) => input.onTransfer?.(direction, transferring),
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
      const reading = readDirection(outcome.value, direction, identity, directionBudget, clock.now() - startedMs)
      return reading ? { kind: 'valid' as const, reading } : { kind: 'failed' as const }
    }

    // 稳定期预热：跑一段只计入流量、不产出读数的传输，让接入层带宽爬坡先结束。
    // 预热由时间结束：截止时间取 `开始 + 生效的预热时长`（构建期由
    // `VITE_PRECISION_SPEED_WARMUP_MS` 注入），字节额度只是异常高速链路的兜底安全帽，
    // 正常链路上永远先到时间。返回预热实际消耗的字节，由调用方从该方向预算里扣除；
    // 失败或超时一律按 0 计，不让预热自身的问题连带正式窗口判失败。预算撑不起预热时直接跳过。
    const stabilize = async (direction: 'download' | 'upload', availableBytes: number): Promise<number> => {
      if (availableBytes < WARMUP_MIN_BUDGET_BYTES) {
        return 0
      }
      const startedMs = clock.now()
      const deadlineMs = Math.min(batch.deadlineMs, startedMs + CONFIGURED_WARMUP_MS)
      const sliceBytes = Math.min(availableBytes, warmupCapBytes(CONFIGURED_WARMUP_MS))
      if (deadlineMs - startedMs < WARMUP_MIN_MS || !isCurrent()) {
        return 0
      }
      const limits = Object.freeze({ deadlineMs, maxBytes: sliceBytes })
      let spent = 0
      // 预热用一次性的连接，不写回共享的 `connection`：连接对象持有打开时的 `limits`，
      // 复用会把预热的额度与「无实时上报」带到正式窗口，正式阶段就拿不到完整预算和读数。
      let warmConnection: MeasurementConnection | undefined
      const operation = runTimedOperation(clock, deadlineMs + HOST_SETTLE_GRACE_MS, () => {
        if (!isCurrent()) {
          throw new Error('inactive round')
        }
        warmConnection ??= adapter.open(candidate, identity, limits)
        if (!isCurrent() || clock.now() >= deadlineMs) {
          throw new Error('deadline')
        }
        return warmConnection[direction](limits)
      })
      stopPhase = operation.cancel
      const outcome = await operation.result
      stopPhase = undefined
      warmConnection?.close()
      if (outcome.kind === 'received') {
        const fact = outcome.value
        const bytes = record(fact)
          ? direction === 'download' ? fact.effectiveBytes : fact.serverReceivedBytes
          : undefined
        if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) {
          spent = Math.min(bytes, availableBytes)
        }
      }
      return isCurrent() ? spent : 0
    }

    // 每个方向先在独立时间窗里预热，再用完整的 `downloadMaxMs` / `uploadMaxMs` 正式测量。
    // 预热只从该方向的字节预算里扣，时间窗一分不占：两个方向仍然各测满 Hub 下发的窗口。
    const downloadBudget = Math.min(totalBytes, budget.downloadMaxBytes)
    const downloadWarm = await stabilize('download', downloadBudget)
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    const download = await phase('download', budget.downloadMaxMs, downloadBudget - downloadWarm, downloadBudget)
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
    const uploadWarm = await stabilize('upload', uploadMax)
    if (!isCurrent()) {
      return { kind: 'cancelled' }
    }
    const upload = await phase('upload', budget.uploadMaxMs, uploadMax - uploadWarm, uploadMax)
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
