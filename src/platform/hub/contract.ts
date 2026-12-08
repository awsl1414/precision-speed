// Precision Speed 定稿契约在前端的唯一落点：错误闭集、状态码映射、版本头名、幂等键格式、
// 能力探测与读数换算。业务模块只从这里取常量与判定，避免同一约定在多个出口各自实现后漂移。
//
// 契约来源：miniapp-hub `openspec/changes/finalize-precision-speed-api/contract.md`。
// 修改这里的任一常量都必须先改契约；前端不得自行扩展闭集或发明新 `kind`。

/** `code` 是闭集；一个 HTTP 状态只对应下列取值（`422` 对应两个）。 */
export const ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'invalid_input',
  'content_rejected',
  'too_many_requests',
  'not_implemented',
  'service_unavailable',
] as const

export type PrecisionSpeedErrorCode = typeof ERROR_CODES[number]

/** `409 conflict` 的 `details.kind` 闭集。 */
export const CONFLICT_KINDS = [
  'idempotency_conflict',
  'revision_conflict',
  'claim_conflict',
  'submission_superseded',
  'action_unattributed',
  'reservation_not_replayable',
  'request_expired',
  'upload_expired',
] as const

/** `422 invalid_input` 的 `details.kind` 闭集；无 `kind` 时必有非空 `issues[]`。 */
export const INVALID_INPUT_KINDS = ['result_ineligible', 'cursor_invalid', 'media_invalid'] as const

/** `503 service_unavailable` 的 `details.kind` 闭集。 */
export const SERVICE_UNAVAILABLE_KINDS = ['review_unavailable'] as const

export type ConflictKind = typeof CONFLICT_KINDS[number]
export type InvalidInputKind = typeof INVALID_INPUT_KINDS[number]

/** 客户端恢复动作。页面据此决定隐藏入口、回到列表还是等待重试，不自行拼文案。 */
export type ErrorRecovery
  = | 'retry'
    | 'sign-in'
    | 'hide'
    | 'back-to-list'
    | 'fix-method'
    | 'refresh'
    | 'shrink'
    | 'use-json'
    | 'fix-fields'
    | 'edit-text'
    | 'wait'
    | 'hide-or-disable'
    | 'later'

/** 每个 `code` 的用户可见文案，逐字取自契约 1.4 表。 */
export const ERROR_COPY: Readonly<Record<PrecisionSpeedErrorCode, string>> = Object.freeze({
  bad_request: '请求格式错误，请重试',
  unauthorized: '请先登录',
  forbidden: '无权执行此操作',
  not_found: '内容不存在或已删除',
  method_not_allowed: '不支持此操作',
  conflict: '操作与当前状态冲突，请刷新后重试',
  payload_too_large: '内容过大',
  unsupported_media_type: '不支持的请求格式',
  invalid_input: '填写内容有误，请检查',
  content_rejected: '内容未通过审核',
  too_many_requests: '请求过于频繁，请稍后重试',
  not_implemented: '该功能尚未开放',
  service_unavailable: '服务暂不可用，请稍后重试',
})

/** 每个 `code` 的恢复动作，逐条取自契约 1.4 表的「恢复动作」列。 */
export const ERROR_RECOVERY: Readonly<Record<PrecisionSpeedErrorCode, ErrorRecovery>> = Object.freeze({
  bad_request: 'retry',
  unauthorized: 'sign-in',
  forbidden: 'hide',
  not_found: 'back-to-list',
  method_not_allowed: 'fix-method',
  conflict: 'refresh',
  payload_too_large: 'shrink',
  unsupported_media_type: 'use-json',
  invalid_input: 'fix-fields',
  content_rejected: 'edit-text',
  too_many_requests: 'wait',
  not_implemented: 'hide-or-disable',
  service_unavailable: 'later',
})

/** 状态码到闭集 `code` 的唯一映射；`422` 允许两个取值。 */
const STATUS_CODES: Readonly<Record<number, readonly PrecisionSpeedErrorCode[]>> = Object.freeze({
  400: ['bad_request'],
  401: ['unauthorized'],
  403: ['forbidden'],
  404: ['not_found'],
  405: ['method_not_allowed'],
  409: ['conflict'],
  413: ['payload_too_large'],
  415: ['unsupported_media_type'],
  422: ['invalid_input', 'content_rejected'],
  429: ['too_many_requests'],
  501: ['not_implemented'],
  503: ['service_unavailable'],
})

/** 成绩域删除用；私存版本改名后只认这一个头名，旧的 `X-Expected-Revision` 已作废。 */
export const RESULT_REVISION_HEADER = 'X-Expected-Result-Revision'
/** 公开槽版本头，仅用于无正文的撤回请求。 */
export const PUBLICATION_REVISION_HEADER = 'X-Expected-Publication-Revision'

/** 保存意图。缺省 `auto`；`explicit` 只绕过部署开关，仍受提交窗与数值上限约束。 */
export type SaveIntent = 'auto' | 'explicit'

export function isSaveIntent(value: unknown): value is SaveIntent {
  return value === 'auto' || value === 'explicit'
}

const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * `Idempotency-Key` 必须是规范小写 UUID v4。大写、带花括号、非 v4 或带连字符变体都按
 * `422 invalid_input` 拒绝，因此这里在出站前先拦，避免一次可避免的失败。
 */
export function isCanonicalIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID_V4.test(value)
}

/**
 * 社区动作键的出站形状白名单：可打印 ASCII、1–128 字节、无首尾空白。
 * 动作键本身由 `createActionKey` 铸成规范小写 UUID v4；这里只做边界形状校验，
 * 不把端口变成第二处铸键逻辑。
 */
export function isPrintableActionKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.trim() !== value) {
    return false
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x21 || code > 0x7E) {
      return false
    }
  }
  return true
}

export interface ContractIssue {
  readonly field: string
  readonly reason: 'unknown' | 'invalid' | 'length' | 'rejected' | 'unavailable' | 'unsupported'
  readonly index?: number
  readonly key?: string
}

export interface ContractError {
  readonly code: PrecisionSpeedErrorCode
  readonly message: string
  readonly kind?: string
  readonly issues?: readonly ContractIssue[]
}

const ISSUE_REASONS = new Set(['unknown', 'invalid', 'length', 'rejected', 'unavailable', 'unsupported'])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function closedSet<T extends string>(set: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (set as readonly string[]).includes(value)
}

function readIssue(value: unknown): ContractIssue | undefined {
  if (!record(value) || typeof value.field !== 'string' || !ISSUE_REASONS.has(value.reason as string)) {
    return
  }
  const reason = value.reason as ContractIssue['reason']
  if (value.index !== undefined && !(typeof value.index === 'number' && Number.isSafeInteger(value.index) && value.index >= 0)) {
    return
  }
  if (value.key !== undefined && typeof value.key !== 'string') {
    return
  }
  return {
    field: value.field,
    reason,
    ...(value.index !== undefined && { index: value.index as number }),
    ...(value.key !== undefined && { key: value.key as string }),
  }
}

/**
 * 解析错误信封并落实闭集规则：`409` 必须带 `details.kind`；`422` 有 `kind` 时须在闭集内，
 * 无 `kind` 时必有非空 `issues[]`；`503` 的 `kind` 若出现须在闭集内。任何越界都返回
 * `undefined`，调用方按协议错误处理，不猜测服务端意图。
 */
export function readContractError(status: number, body: unknown): ContractError | undefined {
  if (!record(body) || typeof body.code !== 'string' || typeof body.message !== 'string' || !('details' in body)) {
    return
  }
  const allowed = STATUS_CODES[status]
  if (!allowed || !closedSet(allowed, body.code)) {
    return
  }
  const code = body.code
  const details = body.details
  if (details !== null && !record(details)) {
    return
  }
  const kind = record(details) && typeof details.kind === 'string' ? details.kind : undefined
  const rawIssues = record(details) && Array.isArray(details.issues) ? details.issues : undefined
  let issues: ContractIssue[] | undefined
  if (rawIssues) {
    const parsed: ContractIssue[] = []
    for (const raw of rawIssues) {
      const issue = readIssue(raw)
      if (!issue) {
        return
      }
      parsed.push(issue)
    }
    issues = parsed
  }
  if (code === 'conflict' && (!kind || !closedSet(CONFLICT_KINDS, kind))) {
    return
  }
  if (code === 'invalid_input') {
    if (kind !== undefined) {
      if (!closedSet(INVALID_INPUT_KINDS, kind)) {
        return
      }
    }
    else if (!issues || issues.length === 0) {
      return
    }
  }
  if (code === 'service_unavailable' && kind !== undefined && !closedSet(SERVICE_UNAVAILABLE_KINDS, kind)) {
    return
  }
  return {
    code,
    message: body.message,
    ...(kind !== undefined && { kind }),
    ...(issues !== undefined && { issues }),
  }
}

/** 用户可见文案与恢复动作；页面不自行拼错误字符串。 */
export function describeError(error: ContractError): { readonly text: string, readonly recovery: ErrorRecovery } {
  return { text: ERROR_COPY[error.code], recovery: ERROR_RECOVERY[error.code] }
}

/**
 * 能力探测：`404` 表示端点不存在，`501` 表示能力未交付。两者都走同一套「隐藏入口」判定，
 * 后端落地后自动可用，前端不需要改判定。仅对契约第 0 节标为「已设计未注册／未交付」的
 * 端点使用；普通资源读取的 `404` 仍是 `not_found`。
 */
export type Capability = 'available' | 'absent' | 'not-implemented'

export function probeCapability(status: number): Capability {
  if (status === 404) {
    return 'absent'
  }
  if (status === 501) {
    return 'not-implemented'
  }
  return 'available'
}

export function capabilityHidden(capability: Capability): boolean {
  return capability !== 'available'
}

/** `Retry-After` 只随 `429` 出现，值为正秒数。 */
export function readRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    return
  }
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined
}

/**
 * 读数换算：契约速率字段以 `Bps` 结尾，单位是 bit/s；用户可见读数保持 Mbps。
 * 展示层只调用这一个换算，不在页面里各写一份除数。
 */
export function bpsToMbps(bps: number): number {
  return bps / 1_000_000
}
