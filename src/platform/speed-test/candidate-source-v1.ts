import type { CandidateRead, RoundClock, RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'
import type { AnonymousHubResponse } from './anonymous-hub.ts'
import { CANDIDATE_REQUEST_LIMIT_MS, PRE_MEASUREMENT_LIMIT_MS } from '../../features/speed-test/candidate-round-contract.ts'
import { runTimedOperation } from '../../features/speed-test/round-timed-operation.ts'
import { CANDIDATE_BODY_MAX_BYTES, parseCandidateDtoV1, readCandidateJson } from './candidate-dto-v1.ts'

export type CandidateResponse = AnonymousHubResponse

interface SourceDependencies {
  readonly clock: RoundClock
  readonly appKey: string
  readonly requestLimitMs?: number
  readonly isSupportedAdapter: (adapterId: string) => boolean
  readonly request: (input: {
    readonly path: string
    readonly method: 'GET'
    readonly maxResponseBytes: number
    readonly deadlineMs: number
  }) => RoundOperation<CandidateResponse>
}

function retryDelayMs(headers: CandidateResponse['headers']): number | undefined {
  const names = Object.keys(headers).filter(name => name.toLowerCase() === 'retry-after')
  const value = names.length === 1 ? headers[names[0]] : undefined
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const delay = Number(value.trim()) * 1000
    if (Number.isSafeInteger(delay) && delay > 0) {
      return delay
    }
  }
}

const ERROR_CODES = new Map<number, string>([
  [400, 'bad_request'],
  [404, 'not_found'],
  [422, 'invalid_input'],
  [429, 'too_many_requests'],
  [503, 'service_unavailable'],
])

function validError(status: number, body: ArrayBuffer): boolean {
  const expected = ERROR_CODES.get(status)
  const value = readCandidateJson(body)
  if (!expected || typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const { code, message, details } = value as Record<string, unknown>
  return code === expected && typeof message === 'string' && message.trim().length > 0 && details === null
}

function finished(value: CandidateRead): RoundOperation<CandidateRead> {
  return { result: Promise.resolve(value), cancel() {} }
}

export function createCandidateSourceV1(deps: SourceDependencies) {
  const { appKey, clock, request, isSupportedAdapter } = deps
  const path = appKey.length <= 63 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(appKey)?.[0] === appKey
    ? `/api/v1/apps/${appKey}/precision-speed/candidates`
    : null
  let inFlight = false
  let retryAtMs: number | null = null

  return function read(input: {
    readonly roundStartedMs: number
    readonly measurementRound: string
    readonly useIpHint?: boolean
    readonly hasSystemProxy?: boolean
  }): RoundOperation<CandidateRead> {
    const { roundStartedMs, measurementRound, useIpHint, hasSystemProxy } = input
    const now = clock.now()
    if (retryAtMs !== null && now < retryAtMs) {
      return finished({ kind: 'rate-limited', retryAtMs })
    }
    if (inFlight) {
      return finished({ kind: 'busy' })
    }
    if (!path || !measurementRound || !Number.isFinite(roundStartedMs) || roundStartedMs > now
      || (hasSystemProxy !== undefined && typeof hasSystemProxy !== 'boolean')) {
      return finished({ kind: 'invalid' })
    }
    // 设计文件只接受 `useIpHint` 与 `hasSystemProxy` 两个查询键，各至多一次。
    const proxy = hasSystemProxy === undefined ? '' : `&hasSystemProxy=${hasSystemProxy}`
    const requestPath = `${path}?useIpHint=${useIpHint === true}${proxy}`
    const roundDeadline = roundStartedMs + PRE_MEASUREMENT_LIMIT_MS
    const requestDeadline = Math.min(roundDeadline, now + (deps.requestLimitMs ?? CANDIDATE_REQUEST_LIMIT_MS))
    let requestedAtMs = now
    let cancelled = false
    inFlight = true
    const operation = runTimedOperation(clock, requestDeadline, () => {
      requestedAtMs = clock.now()
      return request({ path: requestPath, method: 'GET', maxResponseBytes: CANDIDATE_BODY_MAX_BYTES, deadlineMs: requestDeadline })
    })
    const result = operation.result.then((outcome): CandidateRead => {
      inFlight = false
      if (cancelled) {
        return { kind: 'cancelled' }
      }
      if (outcome.kind !== 'received') {
        return outcome
      }
      const { status, body, headers } = outcome.value
      if (status === 429) {
        if (!validError(status, body)) {
          return { kind: 'invalid' }
        }
        const delay = retryDelayMs(headers)
        const retryAt = delay === undefined ? undefined : clock.now() + delay
        retryAtMs = retryAt !== undefined && Number.isSafeInteger(Math.ceil(retryAt)) ? retryAt : null
        return { kind: 'rate-limited', retryAtMs }
      }
      if (status !== 200) {
        return { kind: validError(status, body) ? 'unavailable' : 'invalid' }
      }
      const dto = parseCandidateDtoV1(body)
      if (!dto) {
        return { kind: 'invalid' }
      }
      // 批次截止只表达「这批候选自身还能信到什么时候」：取快照有效期，不再乘上整轮上限。
      // 整轮截止要等看到本批 `budget` 才能推导（前序阶段 + 双向窗口 + 余量），由 `v1-round`
      // 在收到批次后取两者较早值；在这里按旧的 30 秒截断会把上传窗口一起截掉。
      const deadlineMs = requestedAtMs + (dto.expiresAtMs - dto.asOfMs)
      const candidates = dto.candidates.filter(candidate => isSupportedAdapter(candidate.adapterId))
      if (clock.now() >= deadlineMs) {
        return { kind: 'timeout' }
      }
      return candidates.length > 0
        ? {
            kind: 'ready',
            batch: {
              measurementRound,
              snapshotVersion: dto.snapshotVersion,
              deadlineMs,
              // 下载源随批次下发，与候选同级：本轮所有方向都用这一个下载源。
              download: dto.download,
              candidates,
            },
          }
        : { kind: 'unavailable' }
    })
    return {
      result,
      cancel() {
        cancelled = true
        operation.cancel()
      },
    }
  }
}
