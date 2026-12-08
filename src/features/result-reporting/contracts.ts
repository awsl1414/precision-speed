/**
 * 上报未发出或未完成的原因分类。
 *
 * 成绩上报被拒绝时若只剩「没有保存回执」，用户和排查者都无法区分「没登录」「出口不可用」
 * 与「请求失败」；每个分类都必须能对应一个可执行的下一步，否则分类本身没有意义。
 * 分类只描述**授权与出站**阶段，读数不合格（`REPORTING_READING_LIMITS`）不在这里。
 *
 * 这里没有「游客凭证签发中」：凭证在提交时才解析，签发中只是提交的中间态，不是本轮结果。
 * 签发失败、限流与超时归入 `guest-credential`：它们是「凭证没拿到」，与「远端整体不可用」
 * 不是同一件事，给用户的下一步也不同。
 */
export type ReportingFailureKind
  /** 受信装配里没有社区出口：上报功能不存在。 */
  = | 'no-community'
  /** 请求出口不可用（宿主传输缺失、内核关停、游客确认被拒）。 */
    | 'unavailable'
    /** 没有可用的成员会话，也不是游客。 */
    | 'signed-out'
    /** 成员凭证已过期。 */
    | 'credential-expired'
    /** 会话主体与本端装配的作用域不一致。 */
    | 'scope-mismatch'
    /** 游客凭证没能签发（端点未交付、限流、超时）。 */
    | 'guest-credential'
    /** 已授权但出站请求失败（网络、超时、服务端拒绝）。 */
    | 'network'
  /**
   * 起测时没能拿到本轮上报标识（时钟不可用或随机池为空）。
   * 与 `signed-out` 区分：那种情况 `readBinding` 已经给出更具体的分类，
   * 这里只覆盖「身份没被读取过 / 读到了但生不出轮次 id」这一剩余缺口。
   */
    | 'uuid-unavailable'
  /** 读数已产生，但提交窗或查证窗已关闭，本轮不再出站。 */
    | 'out-of-window'
  /** 读数未通过本端口登记：口径未核准或超出部署读数上限。 */
    | 'not-registered'
  /**
   * 同一主体的会话在测速期间换代（重新登录、凭证被刷新、401 后重签）。
   * 与 `scope-mismatch` 分开：主体没变时让用户「切回原账号」是告诉他一件事没发生。
   */
    | 'session-renewed'

export interface ReportingScope {
  readonly deployment: string
  readonly apiTarget: string
  readonly appId: string
  readonly subjectKind: 'guest' | 'member'
  readonly subjectId: string
  readonly credentialInstance: object
  readonly continuity: object
}

// 是否保存成绩由 Hub 部署配置决定，客户端不提供逐轮同意或用户开关；这里只固定原轮作用域与政策时限。

/** 一轮的提交窗与查证窗：部署装配给出的静态政策，不含任何凭证。 */
export interface ReportingPolicy {
  readonly maxSubmitAgeMs: number
  readonly receiptWindowMs: number
}

/**
 * 一轮的身份绑定：测速开始时捕获，此后不可变，中途换号必须作废。
 *
 * 它只回答「这轮属于谁」，不回答「手上有没有凭证」——后者在提交时按绑定解析。
 * 把两者压进同一个捕获点的后果是：游客凭证还没签到时本轮被判为不可上报，
 * 而签发其实在几百毫秒后就完成了。
 */
export interface ReportingBinding {
  readonly deployment: string
  readonly apiTarget: string
  readonly appId: string
  readonly subjectKind: 'guest' | 'member'
  readonly subjectId: string
  readonly policy: ReportingPolicy
}

/**
 * 提交时按绑定解析出的凭证：只在出站那一刻有效。
 *
 * `credentialInstance` / `continuity` 属于凭证而非身份：换凭证不换身份，
 * 所以它们不出现在绑定里，也不会让已经在测的轮次作废。
 */
export interface ReportingCredential {
  readonly scope: ReportingScope
  readonly credentialExpiresAtMs: number
}

export interface Summary {
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

// Hub 合同的保存正文是 `{ summary, intent }`；`intent` 缺省 `auto`，`explicit` 只绕过部署开关。
// 旧 consentRevision 属未知字段，带之即 422。
export interface SaveBody {
  readonly summary: Summary
  readonly intent: 'auto' | 'explicit'
}

function isWireId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w.-]/.test(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * 严格校验即将发出的保存正文：字段集合只能是 `summary`，且摘要字段完整合规。
 * 旧版本会把 `consentRevision` 一并发出，Hub 现在按未知字段 422 拒绝，这里先拦在本端。
 */
const SAVE_BODY_KEYS = new Set(['summary', 'intent'])

export function isSaveBody(value: unknown): value is SaveBody {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const candidate = value as { readonly summary?: unknown, readonly intent?: unknown }
  const keys = Object.keys(candidate)
  // 允许的键集合只有 `summary` 与可选的 `intent`；其他旧同意字段一律拦在本端。
  if (!keys.includes('summary') || keys.some(key => !SAVE_BODY_KEYS.has(key))) {
    return false
  }
  if (candidate.intent !== undefined && candidate.intent !== 'auto' && candidate.intent !== 'explicit') {
    return false
  }
  const summary = candidate.summary
  if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) {
    return false
  }
  const fields = summary as Record<string, unknown>
  return Object.keys(fields).length === 6
    && isWireId(fields.nodeId) && isWireId(fields.methodId) && isTime(fields.completedAtMs)
    && isPositiveInteger(fields.downloadBps) && isPositiveInteger(fields.uploadBps) && isTime(fields.latencyMs)
}

export interface SaveReceipt {
  readonly resultId: string
  readonly resultRevision: string
  readonly retainedUntilMs: number
  readonly comparisonKey: string
}

export interface SaveRegistration {
  readonly maxDownloadBps: number
  readonly maxUploadBps: number
  readonly maxLatencyMs: number
}

interface DirectionReading {
  readonly bytes: number
  readonly elapsedMs: number
}

export interface MeasurementGeneration {
  readonly purpose: 'original-result-round'
}

export interface QualifiedCompletion {
  readonly kind: 'qualified'
  readonly generation: MeasurementGeneration
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly download: DirectionReading
  readonly upload: DirectionReading
  readonly latencyMs: number
}

export interface MeasurementRun {
  readonly result: Promise<QualifiedCompletion | { readonly kind: 'not-qualified' }>
  readonly cancel: () => void
}

export interface SaveOperation {
  /** 本轮测速开始时捕获的身份绑定；出站前再核一次，变了就作废。 */
  readonly binding: ReportingBinding
  readonly roundId: string
  /**
   * 本轮窗口的截止时刻。端口等待游客凭证签发时不得越过它，
   * 否则「等到凭证」就变成「超出提交窗仍要上报」。
   */
  readonly deadlineMs: number
  /**
   * 出站前的最后一道自检：端口解析出凭证后、出站前的**同一同步段**调用它。
   * 返回 false 表示本轮不得出站（身份已变、窗口已过或凭证已过期）。
   */
  readonly authorizeSend: (credential: ReportingCredential) => boolean
}

export interface ScopedResponse {
  readonly scope: ReportingScope
  readonly status: number
  readonly body: unknown
}

export interface ReportingPorts {
  readonly now: () => number
  readonly createSecureUuidV4: () => string | undefined
  /**
   * 起测时捕获身份绑定：只需要身份，不需要凭证。
   * 因此它不会因为「凭证还没到手」返回 undefined——测速不会等签发。
   */
  readonly readBinding: () => ReportingBinding | undefined
  /**
   * 提交时按绑定解析凭证。游客没有令牌时在这里等待签发，上限是 `deadlineMs`；
   * 成员走同步读取，出站前的 `authorizeSend → requestOnce` 之间仍然不得有 await。
   */
  readonly resolveCredential: (binding: ReportingBinding, deadlineMs: number) => Promise<ReportingCredential | undefined>
  readonly readSaveRegistration: (binding: ReportingBinding, nodeId: string, methodId: string) => SaveRegistration | undefined
  readonly startMeasurement: (generation: MeasurementGeneration, readOriginalBinding: () => ReportingBinding | undefined) => MeasurementRun
  readonly save: (operation: SaveOperation, body: SaveBody) => Promise<ScopedResponse>
  readonly readSaveReceipt: (operation: SaveOperation) => Promise<ScopedResponse>
  /**
   * 记录「本轮没能上报」的原因分类。
   *
   * 授权与出站失败由端口自己记账（`readBinding`、`save` 等内部路径），但那几条**放弃路径**
   * 发生在成绩核心里：拿不到轮次 id、读数未登记、窗口已过。没有这个入口，这些轮次只会
   * 停在 `local-only`，页面便退回「没有保存回执」的通用文案，用户无从判断下一步。
   */
  readonly recordFailure: (kind: ReportingFailureKind, stage: 'authorization' | 'outbound') => void
  /**
   * 读出端口当前记着的失败分类（没有则 undefined）。
   *
   * 成绩核心在「请求根本没被放行发出」这类兜底路径上要补一个分类，但端口在
   * `authorizeSend` / `readBinding` 里往往已经记过更具体的原因。先读再写，
   * 避免用一个粗分类盖掉「未登录」「凭证过期」这类用户真正需要的信息。
   */
  readonly readFailure: () => ReportingFailureKind | undefined
}

export type ReportingStatus
  = | { readonly kind: 'local-only' | 'ready' | 'sending' | 'pending' | 'checking' }
    | { readonly kind: 'disabled' }
    | { readonly kind: 'confirmed', readonly binding: ReportingBinding, readonly roundId: string, readonly receipt: SaveReceipt }

export interface ReportingRound {
  readonly localResult: Promise<Summary | undefined>
  readonly cancel: () => void
  readonly status: () => ReportingStatus
  readonly dispatch: () => Promise<void>
  readonly checkReceipt: () => Promise<void>
}
