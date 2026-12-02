import type { HubHttpResponse } from '../../platform/hub/transport.ts'
import { hasJsonResponseMetadata, isUnauthorized, responseHeader } from '../../platform/hub/protocol.ts'

// 上榜固定截止：`completedAtMs` 起 168 小时，撤回再发不延长。
export const PUBLICATION_WINDOW_MS = 168 * 60 * 60 * 1000
export const RESULTS_PAGE_LIMIT = 20
export const RESULTS_PAGE_MAX_LIMIT = 50

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const wireId = /^[\w.-]{1,128}$/

export type OwnResultsErrorCode
  = | 'UNAVAILABLE'
    | 'CANCELLED'
    | 'SESSION_CHANGED'
    | 'AUTH_REQUIRED'
    | 'LEADERBOARD_DISABLED'
    | 'COMPARISON_DISABLED'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'INVALID'
    | 'NOT_IMPLEMENTED'
    | 'RATE_LIMITED'
    | 'PROTOCOL'

export interface OwnResultsFailure {
  readonly code: OwnResultsErrorCode
  readonly retryable: boolean
  readonly status?: number
  readonly retryAfterSeconds?: number
}

export type OwnResultsResult<T> = { readonly ok: true, readonly value: T } | { readonly ok: false, readonly error: OwnResultsFailure }

export interface OwnResultSummary {
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

export type OwnPublicationStateName = 'notPublished' | 'published' | 'withdrawn' | 'expired'

export interface OwnResultPublication {
  readonly state: OwnPublicationStateName
  readonly publicationId: string | null
  readonly publicationRevision: string | null
  readonly expiresAtMs: number | null
}

export interface OwnPrivateResult {
  readonly resultId: string
  readonly roundId: string
  readonly resultRevision: string
  readonly summary: OwnResultSummary
  readonly savedAtMs: number
  readonly retainedUntilMs: number
  readonly publication: OwnResultPublication
  readonly comparisonKey: string
}

export interface OwnResultsPage {
  readonly items: readonly OwnPrivateResult[]
  readonly nextCursor: string | null
  readonly asOfMs: number
}

export interface OwnPublicItem {
  readonly publicationId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
  readonly publishedAtMs: number
  readonly expiresAtMs: number
  readonly source: 'userShare'
}

export interface OwnPublicationPreview {
  readonly resultId: string
  readonly publicationRevision: string
  readonly state: OwnPublicationStateName
  readonly publicItem: OwnPublicItem | null
  readonly eligible: boolean
  readonly expiresAtMs: number
}

export interface OwnPublicationChange {
  readonly resultId: string
  readonly publicationRevision: string
  readonly state: OwnPublicationStateName
  readonly expiresAtMs: number
}

export interface OwnClaimPreview {
  readonly claimToken: string
  readonly expiresAtMs: number
  readonly resultId: string
  readonly resultRevision: string
  readonly summary: OwnResultSummary
  readonly retainedUntilMs: number
}

export interface OwnClaimApplied {
  readonly resultId: string
  readonly resultRevision: string
  readonly retainedUntilMs: number
  readonly comparisonKey: string
}

// 成绩域写操作的回执动作闭集；`reporting` 等已作废动作按 422 拒绝，不再保留分支。
export type OwnReceiptAction = 'save' | 'delete' | 'claim' | 'publish' | 'unpublish'

export interface OwnResultAppliedReceipt {
  readonly action: OwnReceiptAction
  readonly key: string
  readonly outcome: 'applied'
  readonly appliedAtMs: number
  readonly result: unknown
}

export interface OwnResultUnresolvedReceipt {
  readonly action: OwnReceiptAction
  readonly key: string
  readonly outcome: 'unresolved'
}

export type OwnResultReceipt = OwnResultAppliedReceipt | OwnResultUnresolvedReceipt

export function ok<T>(value: T): OwnResultsResult<T> {
  return { ok: true, value }
}

export function failure(code: OwnResultsErrorCode, detail: Omit<OwnResultsFailure, 'code' | 'retryable'> = {}): { readonly ok: false, readonly error: OwnResultsFailure } {
  return { ok: false, error: { code, retryable: code === 'UNAVAILABLE' || code === 'RATE_LIMITED', ...detail } }
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && uuidV4.test(value)
}

// 私存 resultRevision 与 publicationRevision 是 1-128 字节的不透明 ASCII 令牌，不是正安全整数。
export function isOpaqueToken(value: unknown): value is string {
  return typeof value === 'string' && wireId.test(value)
}

export function isWireId(value: unknown): value is string {
  return typeof value === 'string' && wireId.test(value)
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return isTime(value) && value > 0
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function printable(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7F) {
      return false
    }
  }
  return true
}

function cursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && printable(value)
}

function errorEnvelope(body: unknown): body is { code: string, message: string, details: unknown } {
  return record(body) && Object.keys(body).length === 3
    && typeof body.code === 'string' && typeof body.message === 'string'
    && 'details' in body
}

const badInput = ['400/bad_request', '413/payload_too_large', '415/unsupported_media_type', '422/invalid_input']
const dependencyFailure = ['408/request_timeout', '500/internal_error', '502/bad_gateway', '503/service_unavailable', '504/gateway_timeout']
const conflicts = ['409/idempotency_conflict', '409/revision_conflict', '409/claim_conflict']

export function decodeOwnResultsResponse(response: HubHttpResponse, accepted: readonly number[]): OwnResultsResult<{ readonly status: number, readonly body: unknown }> {
  const { status, body } = response
  if (status === 401) {
    return failure(isUnauthorized(response) ? 'AUTH_REQUIRED' : 'PROTOCOL', { status })
  }
  if (!hasJsonResponseMetadata(response)) {
    return failure('PROTOCOL', { status })
  }
  if (accepted.includes(status)) {
    return ok({ status, body })
  }
  if (!errorEnvelope(body)) {
    return failure('PROTOCOL', { status })
  }
  if (body.details !== null && !record(body.details)) {
    return failure('PROTOCOL', { status })
  }
  const pair = `${status}/${body.code}`
  if (pair === '429/too_many_requests' && body.details === null) {
    const seconds = responseHeader(response, 'retry-after')
    if (seconds && /^\d+$/.test(seconds) && Number(seconds) > 0) {
      return failure('RATE_LIMITED', { status, retryAfterSeconds: Number(seconds) })
    }
  }
  if (badInput.includes(pair) && (body.details === null || record(body.details))) {
    return failure('INVALID', { status })
  }
  if (pair === '403/leaderboard_disabled') {
    return failure('LEADERBOARD_DISABLED', { status })
  }
  if (pair === '403/comparison_disabled') {
    return failure('COMPARISON_DISABLED', { status })
  }
  if (conflicts.includes(pair)) {
    return failure('CONFLICT', { status })
  }
  // `501 not_implemented` 是 Hub 侧能力未交付，不是依赖故障也不是协议异常：
  // 既不能归为可重试的 UNAVAILABLE，也不能归为不可解释的 PROTOCOL。
  if (pair === '501/not_implemented') {
    return failure('NOT_IMPLEMENTED', { status })
  }
  if (body.details !== null) {
    return failure('PROTOCOL', { status })
  }
  if (dependencyFailure.includes(pair)) {
    return failure('UNAVAILABLE', { status })
  }
  if (pair === '404/not_found') {
    return failure('NOT_FOUND', { status })
  }
  return failure('PROTOCOL', { status })
}

export function readSummary(value: unknown): OwnResultSummary | undefined {
  if (!record(value) || !isWireId(value.nodeId) || !isWireId(value.methodId) || !isTime(value.completedAtMs)
    || !isPositiveInteger(value.downloadBps) || !isPositiveInteger(value.uploadBps) || !isTime(value.latencyMs)) {
    return
  }
  return {
    nodeId: value.nodeId,
    methodId: value.methodId,
    completedAtMs: value.completedAtMs,
    downloadBps: value.downloadBps,
    uploadBps: value.uploadBps,
    latencyMs: value.latencyMs,
  }
}

const states: readonly OwnPublicationStateName[] = ['notPublished', 'published', 'withdrawn', 'expired']

// 公开事实必须与固定截止一致：有 ID 必须有同版令牌，丢失一门就当协议异常，不猜默认值。
function readPublication(value: unknown, summary: OwnResultSummary, now: number): OwnResultPublication | undefined {
  if (!record(value) || !states.includes(value.state as OwnPublicationStateName)) {
    return
  }
  const state = value.state as OwnPublicationStateName
  const { publicationId, publicationRevision, expiresAtMs } = value
  if (state === 'notPublished') {
    return publicationId === null && publicationRevision === null && expiresAtMs === null
      ? { state, publicationId: null, publicationRevision: null, expiresAtMs: null }
      : undefined
  }
  if (publicationId === null && publicationRevision === null && expiresAtMs === null) {
    return state === 'published' ? undefined : { state, publicationId: null, publicationRevision: null, expiresAtMs: null }
  }
  if (!isUuidV4(publicationId) || !isOpaqueToken(publicationRevision) || !isTime(expiresAtMs)
    || expiresAtMs !== summary.completedAtMs + PUBLICATION_WINDOW_MS) {
    return
  }
  if (state === 'published' && expiresAtMs <= now) {
    return
  }
  return { state, publicationId, publicationRevision, expiresAtMs }
}

export function readPrivateResult(value: unknown, now: number): OwnPrivateResult | undefined {
  if (!record(value) || !isUuidV4(value.resultId) || !isUuidV4(value.roundId) || !isOpaqueToken(value.resultRevision)
    || !isTime(value.savedAtMs) || !isTime(value.retainedUntilMs) || !isOpaqueToken(value.comparisonKey)) {
    return
  }
  const summary = readSummary(value.summary)
  if (!summary || value.savedAtMs < summary.completedAtMs || value.retainedUntilMs <= value.savedAtMs
    || value.retainedUntilMs <= now) {
    return
  }
  const publication = readPublication(value.publication, summary, now)
  if (!publication) {
    return
  }
  return {
    resultId: value.resultId,
    roundId: value.roundId,
    resultRevision: value.resultRevision,
    summary,
    savedAtMs: value.savedAtMs,
    retainedUntilMs: value.retainedUntilMs,
    publication,
    comparisonKey: value.comparisonKey,
  }
}

export function readResultsPage(value: unknown, now: number): OwnResultsPage | undefined {
  if (!record(value) || !isTime(value.asOfMs) || !Array.isArray(value.items)
    || value.items.length > RESULTS_PAGE_MAX_LIMIT) {
    return
  }
  if (!(value.nextCursor === null || cursor(value.nextCursor))) {
    return
  }
  const items: OwnPrivateResult[] = []
  const seen = new Set<string>()
  for (const item of value.items) {
    const parsed = readPrivateResult(item, now)
    if (!parsed || seen.has(parsed.resultId)) {
      return
    }
    seen.add(parsed.resultId)
    items.push(parsed)
  }
  return { items, nextCursor: value.nextCursor === null ? null : value.nextCursor, asOfMs: value.asOfMs }
}

export function readPublicItem(value: unknown, now: number): OwnPublicItem | undefined {
  if (!record(value) || !isUuidV4(value.publicationId)
    || !isWireId(value.methodId) || !isTime(value.completedAtMs) || !isPositiveInteger(value.downloadBps)
    || !isPositiveInteger(value.uploadBps) || !isTime(value.latencyMs) || !isTime(value.publishedAtMs)
    || !isTime(value.expiresAtMs) || value.source !== 'userShare') {
    return
  }
  if (value.expiresAtMs !== value.completedAtMs + PUBLICATION_WINDOW_MS || value.expiresAtMs <= now) {
    return
  }
  return {
    publicationId: value.publicationId,
    methodId: value.methodId,
    completedAtMs: value.completedAtMs,
    downloadBps: value.downloadBps,
    uploadBps: value.uploadBps,
    latencyMs: value.latencyMs,
    publishedAtMs: value.publishedAtMs,
    expiresAtMs: value.expiresAtMs,
    source: 'userShare',
  }
}

export function readPublicationPreview(value: unknown, resultId: string, now: number): OwnPublicationPreview | undefined {
  if (!record(value) || value.resultId !== resultId || !isOpaqueToken(value.publicationRevision)
    || !states.includes(value.state as OwnPublicationStateName) || typeof value.eligible !== 'boolean'
    || !isTime(value.expiresAtMs)) {
    return
  }
  const state = value.state as OwnPublicationStateName
  if (value.publicItem === null) {
    // 不可发布时公开字段为 null；仍靠独立 publicationRevision 识别可撤回的已公开版。
    return value.eligible
      ? undefined
      : {
          resultId,
          publicationRevision: value.publicationRevision,
          state,
          publicItem: null,
          eligible: false,
          expiresAtMs: value.expiresAtMs,
        }
  }
  const publicItem = readPublicItem(value.publicItem, now)
  if (!publicItem || publicItem.expiresAtMs !== value.expiresAtMs) {
    return
  }
  return {
    resultId,
    publicationRevision: value.publicationRevision,
    state,
    publicItem,
    eligible: value.eligible,
    expiresAtMs: value.expiresAtMs,
  }
}

export function readPublicationChange(value: unknown, resultId: string, now: number): OwnPublicationChange | undefined {
  if (!record(value) || value.resultId !== resultId || !isOpaqueToken(value.publicationRevision)
    || !states.includes(value.state as OwnPublicationStateName) || !isTime(value.expiresAtMs)) {
    return
  }
  const state = value.state as OwnPublicationStateName
  if (state === 'published' && value.expiresAtMs <= now) {
    return
  }
  return {
    resultId,
    publicationRevision: value.publicationRevision,
    state,
    expiresAtMs: value.expiresAtMs,
  }
}

export function readClaimPreview(value: unknown, resultId: string, now: number): OwnClaimPreview | undefined {
  if (!record(value) || value.resultId !== resultId || !isOpaqueToken(value.resultRevision)
    || typeof value.claimToken !== 'string' || !value.claimToken || value.claimToken.length > 4096
    || !isTime(value.expiresAtMs) || value.expiresAtMs <= now
    || !isTime(value.retainedUntilMs) || value.retainedUntilMs <= now) {
    return
  }
  const summary = readSummary(value.summary)
  if (!summary) {
    return
  }
  return {
    claimToken: value.claimToken,
    expiresAtMs: value.expiresAtMs,
    resultId,
    resultRevision: value.resultRevision,
    summary,
    retainedUntilMs: value.retainedUntilMs,
  }
}

export function readClaimApplied(value: unknown, resultId: string, now: number): OwnClaimApplied | undefined {
  if (!record(value) || value.resultId !== resultId || !isOpaqueToken(value.resultRevision)
    || !isTime(value.retainedUntilMs) || value.retainedUntilMs <= now || !isOpaqueToken(value.comparisonKey)) {
    return
  }
  return {
    resultId,
    resultRevision: value.resultRevision,
    retainedUntilMs: value.retainedUntilMs,
    comparisonKey: value.comparisonKey,
  }
}

// 保存回执：`disabled` 表示部署未接收本轮上报，未写入任何行；`applied` 的 `result`
// 可能为 null（原主体已无权查看时脉敏），客户端 MUST NOT 把 null 当失败。
export interface OwnSaveReceipt {
  readonly resultId: string
  readonly resultRevision: string
  readonly retainedUntilMs: number
  readonly comparisonKey: string
}

export type OwnSaveOutcome
  = | { readonly outcome: 'applied', readonly result: OwnSaveReceipt | null }
    | { readonly outcome: 'disabled' }

function readSaveReceipt(value: unknown, resultId: string, now: number): OwnSaveReceipt | undefined {
  if (!record(value) || value.resultId !== resultId || !isOpaqueToken(value.resultRevision)
    || !isTime(value.retainedUntilMs) || value.retainedUntilMs <= now || !isOpaqueToken(value.comparisonKey)) {
    return
  }
  return {
    resultId,
    resultRevision: value.resultRevision,
    retainedUntilMs: value.retainedUntilMs,
    comparisonKey: value.comparisonKey,
  }
}

export function readSaveOutcome(value: unknown, resultId: string, now: number): OwnSaveOutcome | undefined {
  if (!record(value)) {
    return
  }
  if (value.outcome === 'disabled') {
    return value.action === 'save' && value.key === resultId ? { outcome: 'disabled' } : undefined
  }
  const receipt = readReceipt(value, 'save', resultId)
  if (!receipt || receipt.outcome !== 'applied') {
    return
  }
  if (receipt.result === null) {
    return { outcome: 'applied', result: null }
  }
  const result = readSaveReceipt(receipt.result, resultId, now)
  return result ? { outcome: 'applied', result } : undefined
}

// 回执只认原动作与原键；`unresolved` 不证明未提交，普通 404 也不解释为确定失败。
export function readReceipt(value: unknown, action: OwnReceiptAction, key: string): OwnResultReceipt | undefined {
  if (!record(value) || value.action !== action || value.key !== key) {
    return
  }
  if (value.outcome === 'unresolved') {
    return { action, key, outcome: 'unresolved' }
  }
  if (value.outcome !== 'applied' || !isTime(value.appliedAtMs)) {
    return
  }
  return { action, key, outcome: 'applied', appliedAtMs: value.appliedAtMs, result: value.result ?? null }
}

export function readDeleteReceiptResult(value: unknown, resultId: string): { readonly resultId: string } | undefined {
  if (!record(value) || value.resultId !== resultId) {
    return
  }
  return { resultId }
}

export function isReceiptAction(value: unknown): value is OwnReceiptAction {
  return value === 'save' || value === 'delete'
    || value === 'claim' || value === 'publish' || value === 'unpublish'
}

export function isActionKey(value: unknown): value is string {
  return isUuidV4(value)
}

export function isWithinPublicationWindow(completedAtMs: number, now: number): boolean {
  const end = completedAtMs + PUBLICATION_WINDOW_MS
  return Number.isSafeInteger(end) && now < end
}
