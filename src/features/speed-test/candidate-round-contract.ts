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

export function selectionDeadlineMs(batch: CandidateBatch, candidate: RoundCandidate, selectionStartedMs: number, weak: boolean): number {
  return Math.min(batch.deadlineMs, selectionStartedMs + Math.min(weak ? 2_000 : 1_200, candidate.budget.selectionMaxMs))
}
