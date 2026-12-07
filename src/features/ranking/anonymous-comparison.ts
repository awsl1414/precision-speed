import type { SpeedHistoryRecord } from '../history/index.ts'
import type { BoardFailure, BoardResponse } from './anonymous-board-wire.ts'
import type { PublicBoardClock } from './anonymous-board.ts'
import { HUB_REQUEST_TIMEOUT_MS } from '../../platform/wechat/hub-timeout.ts'
import { BOARD_MAX_BYTES, BOARD_WINDOW_MS, compatible, epoch, exact, metric, readAnonymousResponse } from './anonymous-board-wire.ts'

export interface ComparisonSummary {
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

export interface ComparisonEvidence {
  readonly summary: ComparisonSummary
  readonly attribution:
    | { readonly status: 'not-saved' | 'unknown' }
    | { readonly status: 'saved', readonly comparisonKey?: string, readonly retainedUntilMs: number }
}

export type ReadComparisonEvidence = (record: Readonly<SpeedHistoryRecord>, scope: Readonly<{ origin: string, app: string }>) => ComparisonEvidence | undefined

export interface ComparisonRequest {
  readonly url: string
  readonly method: 'POST'
  readonly headers: Readonly<{ 'Accept': 'application/json', 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key'?: string }>
  readonly bodyText: string
  readonly credentials: 'omit'
  readonly redirect: 'error'
  readonly cache: 'no-store'
  readonly maxResponseBytes: number
  readonly timeoutMs: number
}

export type ComparisonTransport = (request: ComparisonRequest) => {
  readonly result: Promise<BoardResponse>
  readonly cancel: () => void
}

export interface ComparisonData {
  readonly asOfMs: number
  readonly sampleCount: number
  readonly downloadPercentile: number | null
  readonly uploadPercentile: number | null
}

export type ComparisonUnavailable = 'no-record' | 'history' | 'clock' | 'registration' | 'attribution' | 'transport'
type ComparisonStatus = ComparisonUnavailable | 'available' | 'loading' | 'ready' | 'insufficient' | 'failed'

interface LocalReading {
  readonly completedAtMs: number
  readonly downloadMbps: number
  readonly uploadMbps: number
  readonly latencyMs: number
}

export interface ComparisonSnapshot {
  readonly status: ComparisonStatus
  readonly reading: LocalReading | null
  readonly result: ComparisonData | null
  readonly canSend: boolean
  readonly nextExpiryMs: number | null
  readonly retryAtMs: number | null
}

interface ActiveComparison {
  readonly result: Promise<void>
  readonly stop: () => void
}

interface Target {
  readonly identity: string
  readonly bodyText: string
  readonly expiresAtMs: number
}

const RESULT_KEYS = new Set(['asOfMs', 'sampleCount', 'downloadPercentile', 'uploadPercentile'])
const ID = /^[\w.-]{1,128}$/

function registeredSummary(evidence: ComparisonEvidence | undefined, record: SpeedHistoryRecord): ComparisonSummary | undefined {
  if (!evidence) {
    return
  }
  const { nodeId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs } = evidence.summary
  if (exact(ID, nodeId) && exact(ID, methodId) && completedAtMs === record.completedAt
    && metric(downloadBps, 1) && metric(uploadBps, 1) && metric(latencyMs, 0)) {
    return { nodeId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs }
  }
}

function resultFrom(response: BoardResponse, request: ComparisonRequest, startedAt: number, now: number, skew: number): ComparisonData | BoardFailure {
  const parsed = readAnonymousResponse(response, request, now)
  if ('kind' in parsed) {
    return parsed
  }
  const { body } = parsed
  const { asOfMs, sampleCount, downloadPercentile, uploadPercentile } = body
  if (!compatible(body, RESULT_KEYS) || !epoch(asOfMs) || asOfMs < startedAt - skew || asOfMs > now + skew || !metric(sampleCount, 0)) {
    return { kind: 'protocol' }
  }
  const percentile = (value: unknown): value is number | null => sampleCount < 20 ? value === null : metric(value, 0) && value <= 100
  if (!percentile(downloadPercentile) || !percentile(uploadPercentile)) {
    return { kind: 'protocol' }
  }
  return { asOfMs, sampleCount, downloadPercentile, uploadPercentile }
}

function localReading(record: SpeedHistoryRecord): LocalReading {
  return {
    completedAtMs: record.completedAt,
    downloadMbps: record.downloadMbps,
    uploadMbps: record.uploadMbps,
    latencyMs: record.latencyMs,
  }
}

export function createAnonymousComparison({ endpoint, transport, clock, skew, readEvidence, readHistory, createActionKey }: {
  readonly endpoint?: string
  readonly transport?: ComparisonTransport
  readonly clock: PublicBoardClock
  readonly skew: number
  readonly readEvidence?: (record: Readonly<SpeedHistoryRecord>) => ComparisonEvidence | undefined
  readonly readHistory: () => { readonly status: 'ready', readonly value: readonly SpeedHistoryRecord[] } | { readonly status: 'read-failed' }
  /** 比较是必须带 `Idempotency-Key` 的 POST；缺安全随机键时不发请求。 */
  readonly createActionKey?: () => string | undefined
}) {
  let active: ActiveComparison | undefined
  let target: Target | undefined
  let reading: LocalReading | null = null
  let expiry: number | null = null
  let available: ComparisonUnavailable | 'available' = 'no-record'
  let lastClock = 0
  let data: ComparisonData | null = null
  let failure = false
  let retryAtMs = 0

  function updateTarget(next?: Target) {
    if (target?.identity === next?.identity) {
      return
    }
    active?.stop()
    data = null
    failure = false
    target = next
  }

  function candidate(now: number, record: SpeedHistoryRecord, summary: ComparisonSummary, attribution: ComparisonEvidence['attribution']): Target | undefined {
    let expiresAtMs = summary.completedAtMs + BOARD_WINDOW_MS
    let bodyText: string
    if (attribution.status === 'not-saved') {
      bodyText = JSON.stringify({ summary })
    }
    else if (attribution.status === 'saved' && epoch(attribution.retainedUntilMs)
      && exact(/^[\x21-\x7E]{1,512}$/, attribution.comparisonKey)) {
      expiresAtMs = Math.min(expiresAtMs, attribution.retainedUntilMs)
      bodyText = JSON.stringify({ summary, comparisonKey: attribution.comparisonKey })
    }
    else {
      return
    }
    expiresAtMs -= skew
    if (expiresAtMs > now) {
      return { identity: JSON.stringify([record.id, bodyText, expiresAtMs]), bodyText, expiresAtMs }
    }
  }

  function inspect(now: number) {
    const history = readHistory()
    reading = null
    expiry = null
    if (history.status === 'read-failed') {
      available = 'history'
      return
    }
    available = 'no-record'
    for (const record of history.value) {
      const deadline = record.completedAt + BOARD_WINDOW_MS - skew
      if (!epoch(record.completedAt) || deadline <= now) {
        continue
      }
      if (record.completedAt > now) {
        if (!reading) {
          reading = localReading(record)
          expiry = deadline
          available = 'clock'
        }
        continue
      }
      const evidence = readEvidence?.(record)
      const summary = registeredSummary(evidence, record)
      const next = evidence && summary ? candidate(now, record, summary, evidence.attribution) : undefined
      if (!reading || available === 'clock' || next) {
        reading = localReading(record)
        expiry = next?.expiresAtMs ?? deadline
        available = next ? (endpoint && transport ? 'available' : 'transport') : summary ? 'attribution' : 'registration'
      }
      if (next) {
        return available === 'available' ? next : undefined
      }
    }
  }

  function sync(): number | undefined {
    let now: number
    try {
      now = clock.nowMs()
      if (!epoch(now) || now < lastClock) {
        available = 'clock'
        reading = null
        expiry = null
        updateTarget()
        return
      }
      lastClock = now
      updateTarget(inspect(now))
      return now
    }
    catch {
      available = 'history'
      reading = null
      expiry = null
      updateTarget()
    }
  }

  function getSnapshot(): ComparisonSnapshot {
    const now = sync()
    let status: ComparisonStatus = available
    if (target) {
      status = active ? 'loading' : failure ? 'failed' : !data ? 'available' : data.sampleCount < 20 ? 'insufficient' : 'ready'
    }
    return { status, reading, result: data, canSend: !!target && !active && now !== undefined && now >= retryAtMs, nextExpiryMs: expiry, retryAtMs: target && now !== undefined && now < retryAtMs ? retryAtMs : null }
  }

  function sendConfirmed(expected: Target): Promise<void> {
    const now = sync()
    if (active) {
      return active.result
    }
    if (target !== expected || !endpoint || !transport || now === undefined || now < retryAtMs) {
      return Promise.resolve()
    }
    const startedAt = now
    const deadline = Math.min(startedAt + HUB_REQUEST_TIMEOUT_MS, target.expiresAtMs)
    // 匿名比较必须是带规范动作键的 POST；池空时不发请求，显式失败并等待用户重试。
    const actionKey = createActionKey?.()
    if (!actionKey) {
      failure = true
      return Promise.resolve()
    }
    const request: ComparisonRequest = Object.freeze({
      url: endpoint,
      method: 'POST',
      headers: Object.freeze({ 'Accept': 'application/json', 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': actionKey }),
      bodyText: target.bodyText,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      maxResponseBytes: BOARD_MAX_BYTES,
      timeoutMs: deadline - now,
    })
    let resolve!: () => void
    const result = new Promise<void>((done) => {
      resolve = done
    })
    let clearTimer: (() => void) | undefined
    let cancelRequest: (() => void) | undefined
    let read: ActiveComparison

    function cleanup(cancel?: () => void) {
      try {
        cancel?.()
      }
      catch {
        // 即使宿主撤销失败，也不再接受此查询回调。
      }
    }

    function finish(failed: boolean, abort: boolean) {
      if (active !== read) {
        return
      }
      active = undefined
      failure = failed
      cleanup(clearTimer)
      if (abort) {
        cleanup(cancelRequest)
      }
      resolve()
    }

    function receive(response: BoardResponse) {
      if (active !== read) {
        return
      }
      const at = sync()
      if (active !== read || at === undefined) {
        return
      }
      if (at >= deadline) {
        finish(true, true)
        return
      }
      const parsed = resultFrom(response, request, startedAt, at, skew)
      if ('kind' in parsed) {
        if (parsed.kind === 'rate-limited') {
          retryAtMs = parsed.retryAtMs
        }
        finish(true, false)
      }
      else if (data && parsed.asOfMs < data.asOfMs) {
        finish(true, false)
      }
      else {
        data = parsed
        finish(false, false)
      }
    }

    read = { result, stop: () => finish(failure, true) }
    active = read
    try {
      clearTimer = clock.schedule(request.timeoutMs, () => finish(true, true))
      if (active !== read) {
        cleanup(clearTimer)
        return result
      }
      const operation = transport(request)
      cancelRequest = () => operation.cancel()
      if (active !== read) {
        cleanup(cancelRequest)
      }
      void operation.result.then((response) => {
        try {
          receive(response)
        }
        catch {
          finish(true, true)
        }
      }, () => finish(true, false))
    }
    catch {
      finish(true, true)
    }
    return result
  }

  function prepareSend(): (() => Promise<void>) | undefined {
    if (!getSnapshot().canSend || !target) {
      return
    }
    const expected = target
    let consumed = false
    return () => {
      if (consumed) {
        return Promise.resolve()
      }
      consumed = true
      return sendConfirmed(expected)
    }
  }

  return { getSnapshot, prepareSend, cancel: () => active?.stop() }
}
