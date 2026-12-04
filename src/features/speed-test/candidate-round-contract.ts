import { CONNECTION_LIMIT_MS, PING_LIMIT_MS } from './measurement.ts'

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

// 下行来源的协议族，只有两种取值。客户端按它分派测量协议，不靠主机名或 URL 形状猜：
// `direct` 是部署方配置的固定 https 直链，认 `Range` 分段读；`node` 是本轮候选所属节点的
// `/download`，认自己的 `?size=`。
// 新增来源若要走别的协议，必须同时改 `measurement-adapter.ts` 的分派（那里按「非 node 即直链」
// 判），否则它会静默落进直链路径。
export type DownloadSourceKind = 'direct' | 'node'

/** 批次级下载源：地址加一个显式的来源标签。 */
export interface DownloadSource extends CandidateEndpoint {
  readonly source: DownloadSourceKind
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
  // 候选只声明上传端点，由 Hub 按 T5 实测协议投影，与 socket 同主机同端口。
  // 下载端点不再挂在候选上：它是批次级来源，见 `CandidateBatch.download`。
  readonly upload?: CandidateEndpoint
  readonly budget: CandidateBudget
}

/**
 * 一轮的事实绑定：方向事实与控制回执都只带这三项。下载端点不放这里，避免把某个下载源
 * 写进逐条候选或成绩记录。
 */
export interface RoundBinding {
  readonly snapshotVersion: string
  readonly endpointFingerprint: string
  readonly measurementRound: string
}

/** 适配器按这一轮的身份构造读数：绑定令牌之外还带本轮唯一下载源。 */
export interface RoundIdentity extends RoundBinding {
  readonly download: DownloadSource
}

export interface CandidateBatch {
  readonly measurementRound: string
  readonly snapshotVersion: string
  readonly deadlineMs: number
  // 本轮唯一下载源（与 candidates 同级，由 Hub 按部署配置选定直链或节点）。
  // 直链与测速节点不是同一台主机，所以它不参与候选的同源检查，也不能由 socket 推导。
  // `source` 显式标出走哪条协议，客户端只按它分派，不做运行时回退：这一轮下载失败就是本轮失败。
  readonly download: DownloadSource
  readonly candidates: readonly RoundCandidate[]
}

export type CandidateRead
  = | { readonly kind: 'ready', readonly batch: CandidateBatch }
    | { readonly kind: 'rate-limited', readonly retryAtMs: number | null }
    | { readonly kind: 'cancelled' | 'timeout' | 'failed' | 'invalid' | 'unavailable' | 'busy' }

// 一个批次最多接收的候选条数。Hub 下发全部合格节点（最多 6，见 T109），不再截到 3；
// 客户端这里只是接收上界，不排序、不截断：超过即视为发布方违约，整批拒绝。
// 与 `candidates.ts` 的 `MAX_CANDIDATES`（本地清单排名输出上限）不是一个概念。
export const MAX_BATCH_CANDIDATES = 6

// ── 整轮预算的推导 ──────────────────────────────────────────────────────────
// 一轮的墙钟上限不能拍一个固定值：它必须覆盖前序阶段（一个字节的吞吐都不产生）加上两个方向
// 各自的名义窗口，再留调度余量。否则前序阶段每多花一秒，都是从后一个方向的窗口里扣的。
//
// 下面每一项都必须等于该阶段实际生效的上限，改任一阶段上限时同步这里；漏改会让整轮截止
// 小于各阶段之和，表现为「上传还没测满就结束」，本文件的回归用例会因此失败。
//   读网络类型  CONNECTION_LIMIT_MS        1_000
//   候选请求    CANDIDATE_REQUEST_LIMIT_MS 2_000
//   选点探测    SELECTION_WINDOW_MS        1_200（弱网 2_000，仍落在 Hub 的 selectionMaxMs 内）
//   正式延迟    LATENCY_SAMPLE_COUNT × PING_LIMIT_MS = 3 × 2_500 = 7_500
export const CANDIDATE_REQUEST_LIMIT_MS = 2_000
export const SELECTION_WINDOW_MS = 1_200
export const SELECTION_WINDOW_WEAK_MS = 2_000
export const LATENCY_SAMPLE_COUNT = 3

// 阶段切换与宿主回调的调度余量。微信的定时器在 JS 线程被渲染或 setData 占住时会晚触发，
// 下载到点结算也可能晚于名义截止；没有余量时这些抖动会直接吃掉上传的窗口。
export const ROUND_MARGIN_MS = 6_000

export const PRE_MEASUREMENT_BUDGET_MS = CONNECTION_LIMIT_MS + CANDIDATE_REQUEST_LIMIT_MS
  + SELECTION_WINDOW_MS + LATENCY_SAMPLE_COUNT * PING_LIMIT_MS

// 拿到候选之前只需要覆盖前序阶段：候选未到时没有任何方向能开始测量。候选到达后按 Hub 下发的
// 预算重算整轮截止并重新挂表，见 `roundBudgetMs`。
export const PRE_MEASUREMENT_LIMIT_MS = PRE_MEASUREMENT_BUDGET_MS + ROUND_MARGIN_MS

/**
 * 一轮的墙钟上限：前序阶段上限之和 + 两个方向的 Hub 名义窗口 + 调度余量。
 * 双向窗口各自独立计入，所以前序阶段即使把自身预算全部用完，也不会挤掉任一个方向的窗口。
 */
export function roundBudgetMs(budget: Pick<CandidateBudget, 'downloadMaxMs' | 'uploadMaxMs'>): number {
  return PRE_MEASUREMENT_BUDGET_MS + budget.downloadMaxMs + budget.uploadMaxMs + ROUND_MARGIN_MS
}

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
  return Math.min(batch.deadlineMs, selectionStartedMs + Math.min(weak ? SELECTION_WINDOW_WEAK_MS : SELECTION_WINDOW_MS, candidate.budget.selectionMaxMs))
}
