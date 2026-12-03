export interface RoundClock {
  now: () => number
  schedule: (delayMs: number, callback: () => void) => () => void
}

export interface RoundOperation<T> {
  readonly result: Promise<T>
  readonly cancel: () => void
}

export interface CandidateBudget {
  readonly selectionMaxMs: number
  readonly selectionMaxRequests: 1
  readonly downloadMaxMs: number
  readonly uploadMaxMs: number
  readonly downloadMaxBytes: number
  readonly uploadMaxBytes: number
  readonly totalMaxBytes: number
}

export interface CandidateEndpoint {
  readonly url: string
  readonly hostname: string
  readonly explicitPort: number | null
  readonly effectivePort: number
}

export interface RoundCandidate {
  readonly id: string
  readonly label: string
  readonly operator: string | null
  readonly province: string | null
  readonly city: string | null
  readonly adapterId: string
  readonly socket: CandidateEndpoint
  readonly control: { readonly kind: 'https-request', readonly endpoint: CandidateEndpoint } | { readonly kind: 'socket' }
  // 吞吐端点与 socket 同主机，由 Hub 按 T5 实测协议投影。旧候选或未登记吞吐的发布没有
  // 这两个字段：解析仍成立，但适配器不得据此构造任何吞吐事实，也不能由 socket 猜出它们。
  readonly download?: CandidateEndpoint
  readonly upload?: CandidateEndpoint
  readonly budget: CandidateBudget
}

export interface CandidateBatch {
  readonly measurementRound: string
  readonly snapshotVersion: string
  readonly deadlineMs: number
  readonly candidates: readonly RoundCandidate[]
}

export type CandidateRead
  = | { readonly kind: 'ready', readonly batch: CandidateBatch }
    | { readonly kind: 'rate-limited', readonly retryAtMs: number | null }
    | { readonly kind: 'cancelled' | 'timeout' | 'failed' | 'invalid' | 'unavailable' | 'busy' }

export const ROUND_LIMIT_MS = 30_000

// 一个批次最多接收的候选条数。Hub 下发全部合格节点（最多 6，见 T109），不再截到 3；
// 客户端这里只是接收上界，不排序、不截断：超过即视为发布方违约，整批拒绝。
// 与 `candidates.ts` 的 `MAX_CANDIDATES`（本地清单排名输出上限）不是一个概念。
export const MAX_BATCH_CANDIDATES = 6

// 选站同时探测几条候选。探测是单批并发而不是串行轮次，首屏等待由窗口
// （普通 1200 ms、弱网 2000 ms）决定，不随接收条数增长；真正的约束是宿主并发建连能力
// 与实测保真度：微信对同时存在的 WSS 连接有平台上限，同一条链路上并发握手越多，
// 设备报出的往返越受排队影响，排名也就越接近噪声。因此按宿主并发封顶，不按接收上限：
// 满批 6 条时第 6 条不发探测，不为多探一条去排到并发上限之外。
// 弱网只探 2 条：2G/3G 上一次握手就占掉 2 秒窗口的大半，并列更多只会互相拖慢。
// 该上限需要真机/IDE 复核宿主 WSS 并发数后才能视为已验证。
export const MAX_PROBED_CANDIDATES = 5
export const MAX_PROBED_CANDIDATES_WEAK = 2

export function probeCandidateLimit(weak: boolean): number {
  return weak ? MAX_PROBED_CANDIDATES_WEAK : MAX_PROBED_CANDIDATES
}

export function selectionDeadlineMs(batch: CandidateBatch, candidate: RoundCandidate, selectionStartedMs: number, weak: boolean): number {
  return Math.min(batch.deadlineMs, selectionStartedMs + Math.min(weak ? 2_000 : 1_200, candidate.budget.selectionMaxMs))
}
