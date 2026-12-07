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

/** 批次级下载源：来源标签必填；只有直链模式带地址。 */
export interface DownloadSource extends Partial<CandidateEndpoint> {
  readonly source: DownloadSourceKind
}

/** 节点模式下一条候选自己的下行地址（该节点的 `/download`）；直链模式没有这个字段。 */
export interface CandidateDownload extends CandidateEndpoint {
  readonly source: 'node'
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
  readonly upload?: CandidateEndpoint
  // 节点模式下本候选自己的下行地址：下行与上行必须落在同一节点，成绩才归得到正确的主机。
  // 直链模式没有这个字段，地址在批次级 `download`。两者互斥，不存在「有就用候选」的回退。
  readonly download?: CandidateDownload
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
  // 本轮的下行安排：直链模式是批次级地址，节点模式逐条候选各带各的。
  // 适配器按 `source` 分派协议，按候选是否带 `download` 取地址，不做回退。
  readonly download: DownloadSource
  readonly candidateDownload?: CandidateDownload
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

// 连接稳定期：第一次吞吐请求前的预热窗口。移动网络的接入层在建连后仍有带宽爬坡
// （TCP 慢启动、无线调制切换、运营商限速策略收敛），直接把首批字节计入读数会得到明显偏高的
// 开局速率。这里先跑一段只计流量、不计读数的传输，等链路吞吐稳定后再进入正式窗口。
//
// 它必须独立于两个方向的窗口：正式读数仍各测满 Hub 下发的 `downloadMaxMs` / `uploadMaxMs`，
// 稳定期只扩大整轮墙钟上限（见 `roundBudgetMs`），不从任一方向的窗口里扣。
// 稳定期流量计入该方向预算，因此预热按方向剩余预算封顶，预算很小时宁可不预热也不超发。

// 预热是**时间窗**，不是字节窗。适配器的 `download` / `upload` 按 `{ deadlineMs, maxBytes }`
// 运行、两者先到者结束，所以字节上限一旦压得比「该时长内真实能收到的字节」还小，就等于把
// 时间语义取消掉：512 KiB 的旧上限在 300 Mbps 上只有 14 ms，用户要求的 1.5 秒预热从未发生。
// 现在字节上限降级为异常链路的兜底安全帽（见 `warmupCapBytes`），正常链路上永远由时间结束预热。

/** 预热时长默认值，也是配置缺失或非法时的回落值。 */
export const WARMUP_DEFAULT_MS = 1_500
// 可配置区间。下限 400 ms：TCP 慢启动退出口与无线调制切换通常要几个往返才收敛，更短的窗口
// 等不到爬坡结束，只是白花流量。上限 5 000 ms：再长不会继续改善读数，只推高整轮墙钟
// （按默认预算两个方向各一次，5 秒会把整轮上限从 40.7 秒推到 47.7 秒）。
// 下限也用作「本轮剩余时间不够跑完一段预热」的判据：那种情况下预热拿不到有效时长，不如跳过。
export const WARMUP_MIN_MS = 400
export const WARMUP_MAX_MS = 5_000
// 预热只为「高带宽链路的爬坡」服务：方向预算够大时才预热，否则跳过。
// 判据是字节而不是比例——产线预算以 GiB 计，比例扣减对它们没有意义；而测试或极小预算下
// 预热会直接吃掉本该用于测量的额度，把可用窗口压到测不出读数。
export const WARMUP_MIN_BUDGET_BYTES = 1024 * 1024
// 安全帽的换算系数：每毫秒字节数。万兆（10 Gbps）链路是 1.25 MB/ms，这里取两倍
// （≈20 Gbps），于是安全帽只在「比万兆还快一倍」的链路上才会先于时间触发，含万兆在内的
// 正常链路一律由时间结束预热；同时它仍然是兜底——宿主若忽略 `deadlineMs` 持续回传，
// 单方向最多传到 `预热时长 × 2.5 MB`（默认配置 3.75 GB，且仍受该方向字节预算封顶）。
export const WARMUP_BYTES_PER_MS = 2_500_000

/**
 * 预热字节安全帽。正常链路上远大于该时长内真实能收到的字节，只在异常高速链路或宿主异常
 * 回执（忽略截止时间）时兜底，正常链路上永远由时间结束预热。
 */
export function warmupCapBytes(warmupMs: number): number {
  return Number.isSafeInteger(warmupMs) && warmupMs > 0 ? warmupMs * WARMUP_BYTES_PER_MS : 0
}

// 配置以字符串注入（`import.meta.env` 只给字符串）；数值形状同样接受，日后改为从契约对象下发
// 时不必再改解析。空串、空白串与其他类型一律当缺失。
function warmupNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return raw
  }
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
}

/**
 * 读预热时长配置。只认正整数：缺失、非数字、零与负数一律回落 `WARMUP_DEFAULT_MS`；越界值夹到
 * `[WARMUP_MIN_MS, WARMUP_MAX_MS]` 边界，不报错——预热时长不影响正确性，夹到边界比让构建
 * 失败有用。
 */
export function readWarmupMs(raw: unknown): number {
  const value = warmupNumber(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    return WARMUP_DEFAULT_MS
  }
  return Math.min(WARMUP_MAX_MS, Math.max(WARMUP_MIN_MS, value))
}

// 生效的预热时长。构建期由 `VITE_PRECISION_SPEED_WARMUP_MS` 注入；宿主测试以纯 Node 加载时
// 没有 `import.meta.env`，先探测再读（与 `network-diagnostics.ts` 同一写法）。
const warmupEnv: unknown = typeof import.meta.env === 'undefined'
  ? undefined
  : import.meta.env.VITE_PRECISION_SPEED_WARMUP_MS

export const CONFIGURED_WARMUP_MS: number = readWarmupMs(warmupEnv)

// ── 仪表盘读数的刷新节拍 ──────────────────────────────────────────────────
// 读数是展示值，刷新频率必须由节拍决定而不是由适配器回调频率决定：直链分块模式下
// `onChunkReceived` 每秒可达数十次，按样本发布等于每秒重写数十次仪表盘数字，真机上就是
// 肉眼可见的闪动。节拍把「每拍最多更新一次」变成硬约束，而拍内样本只保留最新一条、
// 字节按累计量相减计入，所以降频不丢数据、也不改变任何一个读数本身的真实性。

/** 读数节拍默认值，也是配置缺失或非法时的回落值。 */
export const READING_INTERVAL_DEFAULT_MS = 1_000
// 下限 250 ms：直链分块每秒数十次回调，更短的节拍几乎等于不节流，仪表盘照样高频重写。
// 上限 5 000 ms：再长的节拍就不是「实时」读数，用户看到的是每秒都在变的数字被定格。
// 保持期取节拍的 2 倍，因此这个区间同时把「空档多久回占位」限定在 [500, 10 000] ms。
export const READING_INTERVAL_MIN_MS = 250
export const READING_INTERVAL_MAX_MS = 5_000

/**
 * 读数刷新节拍配置。规则与 `readWarmupMs` 一致：只认正整数，缺失、非数字、零与负数一律回落
 * `READING_INTERVAL_DEFAULT_MS`；越界值夹到 `[READING_INTERVAL_MIN_MS, READING_INTERVAL_MAX_MS]`
 * 边界而不报错——节拍只影响刷新频率，不影响读数正确性，夹边比让构建失败有用。
 */
export function readReadingIntervalMs(raw: unknown): number {
  const value = warmupNumber(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    return READING_INTERVAL_DEFAULT_MS
  }
  return Math.min(READING_INTERVAL_MAX_MS, Math.max(READING_INTERVAL_MIN_MS, value))
}

// 生效的读数节拍。构建期由 `VITE_PRECISION_SPEED_READING_INTERVAL_MS` 注入；宿主测试以纯
// Node 加载时没有 `import.meta.env`，与预热配置同一写法：先探测再读。
const readingEnv: unknown = typeof import.meta.env === 'undefined'
  ? undefined
  : import.meta.env.VITE_PRECISION_SPEED_READING_INTERVAL_MS

export const CONFIGURED_READING_INTERVAL_MS: number = readReadingIntervalMs(readingEnv)

export const PRE_MEASUREMENT_BUDGET_MS = CONNECTION_LIMIT_MS + CANDIDATE_REQUEST_LIMIT_MS
  + SELECTION_WINDOW_MS + LATENCY_SAMPLE_COUNT * PING_LIMIT_MS

// 拿到候选之前只需要覆盖前序阶段：候选未到时没有任何方向能开始测量。候选到达后按 Hub 下发的
// 预算重算整轮截止并重新挂表，见 `roundBudgetMs`。
export const PRE_MEASUREMENT_LIMIT_MS = PRE_MEASUREMENT_BUDGET_MS + ROUND_MARGIN_MS

/**
 * 一轮的墙钟上限：前序阶段上限之和 + 两个方向的稳定期 + 两个方向的 Hub 名义窗口 + 调度余量。
 * 双向窗口与稳定期各自独立计入，所以前序阶段即使把自身预算全部用完，也不会挤掉任一个
 * 方向的测量窗口。
 *
 * 稳定期部分取**生效的**预热配置值：预热配置调大时整轮上限必须同步变大，否则多出来的预热
 * 时间会从后一个方向的名义窗口里扣。`warmupMs` 参数只为用例注入不同配置，生产调用走默认值。
 */
export function roundBudgetMs(
  budget: Pick<CandidateBudget, 'downloadMaxMs' | 'uploadMaxMs'>,
  warmupMs: number = CONFIGURED_WARMUP_MS,
): number {
  return PRE_MEASUREMENT_BUDGET_MS + 2 * warmupMs
    + budget.downloadMaxMs + budget.uploadMaxMs + ROUND_MARGIN_MS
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
