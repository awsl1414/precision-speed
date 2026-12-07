import type { HubCommunityTermination } from '../../platform/hub/community-port.ts'
import type { HubHttpResponse } from '../../platform/hub/transport.ts'
import type { Issue } from './hub-r7-contract.ts'
import { hasJsonResponseMetadata, isUnauthorized, responseHeader } from '../../platform/hub/protocol.ts'
import { issues, positive, responseShape, string } from './hub-r7-contract.ts'

type LocalCode = 'UNAVAILABLE' | 'AUTH_REQUIRED' | 'SESSION_CHANGED' | 'CANCELLED' | 'PROTOCOL' | 'BAD_REQUEST' | 'CURSOR_INVALID' | 'CONFLICT' | 'REQUEST_EXPIRED' | 'NOT_IMPLEMENTED'
type ServiceCode = LocalCode | 'FORBIDDEN' | 'NOT_FOUND' | 'CONTENT_REJECTED' | 'REVIEW_UNAVAILABLE' | 'RATE_LIMITED'
export type ReceiptConflict = 'submission_superseded' | 'action_unattributed'
export interface CommunityFailure {
  readonly code: ServiceCode
  readonly retryable: boolean
  readonly status?: number
  readonly receiptConflict?: ReceiptConflict
  readonly issues?: readonly Issue[]
  readonly retryAfterSeconds?: number
}
export interface Failed { readonly ok: false, readonly error: CommunityFailure }
export type CommunityResult<T> = { readonly ok: true, readonly value: T } | Failed

export function ok<T>(value: T): CommunityResult<T> {
  return { ok: true, value }
}
export function fail(code: ServiceCode, detail?: Omit<CommunityFailure, 'code' | 'retryable'>): Failed {
  return { ok: false, error: { code, retryable: code === 'UNAVAILABLE' || code === 'REVIEW_UNAVAILABLE' || code === 'RATE_LIMITED', ...detail } }
}

export function sessionTermination(reason: HubCommunityTermination): Failed {
  return reason === 'unauthorized' ? fail('AUTH_REQUIRED', { status: 401 }) : fail('PROTOCOL')
}
// 错误信封同样是服务端响应：Hub 加一个可选诊断字段不该让客户端把真实错误码读成协议异常。
const errorBody = responseShape<{ code: string, message: string, details: unknown }>({ code: string, message: string, details: (_): _ is unknown => true })
const issueDetails = responseShape({ issues })
const markedReview = responseShape<{ kind: 'review_unavailable', issues: readonly Issue[] }>({ kind: (value): value is 'review_unavailable' => value === 'review_unavailable', issues })
const conflictDetails = responseShape<{ kind: ReceiptConflict }>({ kind: (value): value is ReceiptConflict => value === 'submission_superseded' || value === 'action_unattributed' })

const badInput = ['400/bad_request', '413/payload_too_large', '415/unsupported_media_type', '422/invalid_input']
const dependencyFailure = ['408/request_timeout', '500/internal_error', '502/bad_gateway', '503/service_unavailable', '504/gateway_timeout']

export function decode<T>(response: HubHttpResponse, allowed: readonly number[], guard: (value: unknown) => value is T, submission: boolean): CommunityResult<{ status: number, data: T }> {
  const { status, body } = response
  if (status === 401) {
    return sessionTermination(isUnauthorized(response) ? 'unauthorized' : 'invalid-401')
  }
  if (!hasJsonResponseMetadata(response)) {
    return fail('PROTOCOL')
  }
  if (allowed.includes(status)) {
    return guard(body) ? ok({ status, data: body }) : fail('PROTOCOL')
  }
  if (!errorBody(body)) {
    return fail('PROTOCOL')
  }

  const { details } = body
  const pair = `${status}/${body.code}`
  if (pair === '429/too_many_requests' && details === null) {
    const seconds = responseHeader(response, 'retry-after')
    if (seconds && /^\d+$/.test(seconds) && positive(Number(seconds))) {
      return fail('RATE_LIMITED', { status, retryAfterSeconds: Number(seconds) })
    }
  }
  const safeIssues = issueDetails(details) ? details.issues : undefined
  // Hub 尚未交付的随帖能力（现为测速记录）固定回 422 not_implemented 并附 issues。配图已受理。
  // 这是平台能力缺失而不是依赖故障：若落到 PROTOCOL 会被上层当作可重试的不可用，
  // 用户重试多少次也发不出去，所以单列一个不可重试码。
  if (pair === '422/not_implemented' && (details === null || safeIssues)) {
    return fail('NOT_IMPLEMENTED', { status, ...(safeIssues && { issues: safeIssues }) })
  }
  if (badInput.includes(pair) && (details === null || safeIssues)) {
    return fail('BAD_REQUEST', { status, ...(safeIssues && { issues: safeIssues }) })
  }
  if (pair === '422/content_rejected' && safeIssues?.length && safeIssues.every(issue => issue.reason === 'rejected')) {
    return fail('CONTENT_REJECTED', { status, issues: safeIssues })
  }
  if (pair === '503/service_unavailable' && markedReview(details) && details.issues.length && details.issues.every(issue => issue.reason === 'unavailable')) {
    return fail('REVIEW_UNAVAILABLE', { status, issues: details.issues })
  }
  if (pair === '409/conflict' && submission && conflictDetails(details)) {
    return fail('CONFLICT', { status, receiptConflict: details.kind })
  }
  if (details === null) {
    if (dependencyFailure.includes(pair)) {
      return fail('UNAVAILABLE', { status })
    }
    if (pair === '409/conflict') {
      return fail('CONFLICT', { status })
    }
    if (pair === '409/request_expired') {
      return fail('REQUEST_EXPIRED', { status })
    }
    if (pair === '404/not_found') {
      return fail('NOT_FOUND', { status })
    }
    if (pair === '403/forbidden') {
      return fail('FORBIDDEN', { status })
    }
    if (pair === '422/cursor_invalid') {
      return fail('CURSOR_INVALID', { status })
    }
  }
  return fail('PROTOCOL')
}
