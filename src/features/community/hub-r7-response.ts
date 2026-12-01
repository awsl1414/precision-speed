import type { HubHttpResponse } from '../../platform/hub/transport.ts'
import type { Issue } from './hub-r7-contract.ts'
import { issues, positive, shape, string } from './hub-r7-contract.ts'

type LocalCode = 'UNAVAILABLE' | 'AUTH_REQUIRED' | 'SESSION_CHANGED' | 'CANCELLED' | 'PROTOCOL' | 'BAD_REQUEST' | 'CURSOR_INVALID' | 'CONFLICT' | 'REQUEST_EXPIRED'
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
export type Failed = { readonly ok: false, readonly error: CommunityFailure }
export type CommunityResult<T> = { readonly ok: true, readonly value: T } | Failed

export function ok<T>(value: T): CommunityResult<T> {
  return { ok: true, value }
}
export function fail(code: ServiceCode, detail?: Omit<CommunityFailure, 'code' | 'retryable'>): Failed {
  return { ok: false, error: { code, retryable: code === 'UNAVAILABLE' || code === 'REVIEW_UNAVAILABLE' || code === 'RATE_LIMITED', ...detail } }
}

function header(response: HubHttpResponse, name: string) {
  const keys = Object.keys(response.headers).filter(key => key.toLowerCase() === name)
  return keys.length === 1 ? response.headers[keys[0]] : undefined
}
const errorBody = shape<{ code: string, message: string, details: unknown }>({ code: string, message: string, details: (_): _ is unknown => true })
const issueDetails = shape({ issues })
const markedReview = shape<{ kind: 'review_unavailable', issues: readonly Issue[] }>({ kind: (value): value is 'review_unavailable' => value === 'review_unavailable', issues })
const conflictDetails = shape<{ kind: ReceiptConflict }>({ kind: (value): value is ReceiptConflict => value === 'submission_superseded' || value === 'action_unattributed' })

const badInput = ['400/bad_request', '413/payload_too_large', '415/unsupported_media_type', '422/invalid_input']
const dependencyFailure = ['408/request_timeout', '500/internal_error', '502/bad_gateway', '503/service_unavailable', '504/gateway_timeout']

export function decode<T>(response: HubHttpResponse, allowed: readonly number[], guard: (value: unknown) => value is T, submission: boolean): CommunityResult<{ status: number, data: T }> {
  const { status, body } = response
  if (!header(response, 'x-request-id')?.trim()
    || !header(response, 'cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store')
    || header(response, 'content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('PROTOCOL')
  }
  if (allowed.includes(status)) {
    return guard(body) ? ok({ status, data: body }) : fail('PROTOCOL')
  }
  if (!errorBody(body))
    return fail('PROTOCOL')

  const { details } = body
  const pair = `${status}/${body.code}`
  if (pair === '401/unauthorized' && details === null && header(response, 'www-authenticate')?.toLowerCase() === 'bearer')
    return fail('AUTH_REQUIRED', { status })
  if (pair === '429/too_many_requests' && details === null) {
    const seconds = header(response, 'retry-after')
    if (seconds && /^\d+$/.test(seconds) && positive(Number(seconds)))
      return fail('RATE_LIMITED', { status, retryAfterSeconds: Number(seconds) })
  }
  const safeIssues = issueDetails(details) ? details.issues : undefined
  if (badInput.includes(pair) && (details === null || safeIssues))
    return fail('BAD_REQUEST', { status, ...(safeIssues && { issues: safeIssues }) })
  if (pair === '422/content_rejected' && safeIssues?.length && safeIssues.every(issue => issue.reason === 'rejected'))
    return fail('CONTENT_REJECTED', { status, issues: safeIssues })
  if (pair === '503/service_unavailable' && markedReview(details) && details.issues.length && details.issues.every(issue => issue.reason === 'unavailable'))
    return fail('REVIEW_UNAVAILABLE', { status, issues: details.issues })
  if (pair === '409/conflict' && submission && conflictDetails(details))
    return fail('CONFLICT', { status, receiptConflict: details.kind })
  if (details === null) {
    if (dependencyFailure.includes(pair))
      return fail('UNAVAILABLE', { status })
    if (pair === '409/conflict')
      return fail('CONFLICT', { status })
    if (pair === '409/request_expired')
      return fail('REQUEST_EXPIRED', { status })
    if (pair === '404/not_found')
      return fail('NOT_FOUND', { status })
    if (pair === '403/forbidden')
      return fail('FORBIDDEN', { status })
    if (pair === '422/cursor_invalid')
      return fail('CURSOR_INVALID', { status })
  }
  return fail('PROTOCOL')
}
