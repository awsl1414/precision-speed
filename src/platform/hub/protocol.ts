import type { HubHttpResponse } from './transport.ts'

const errors = {
  400: ['invalid_login_code', 'bad_request'],
  403: ['login_blocked'],
  404: ['not_found'],
  408: ['request_timeout'],
  413: ['payload_too_large'],
  415: ['unsupported_media_type'],
  422: ['invalid_input'],
  429: ['too_many_requests'],
  500: ['internal_error'],
  502: ['bad_gateway'],
  503: ['service_unavailable'],
  504: ['gateway_timeout'],
} as const

export type HubFailure =
  | { readonly kind: 'unavailable' | 'cancelled' | 'transport' | 'protocol' | 'invalid-code' | 'signed-out' | 'identity-mismatch' }
  | { readonly kind: 'hub-error', readonly status: number, readonly code: typeof errors[keyof typeof errors][number] | 'unauthorized' }

export type HubResult<T> = { readonly ok: true, readonly value: T } | { readonly ok: false, readonly error: HubFailure }

export function ok<T>(value: T): HubResult<T> {
  return { ok: true, value }
}

export function fail(kind: Exclude<HubFailure['kind'], 'hub-error'>): HubResult<never> {
  return { ok: false, error: { kind } }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function header(response: HubHttpResponse, name: string): string | undefined {
  const keys = Object.keys(response.headers).filter(key => key.toLowerCase() === name)
  return keys.length === 1 ? response.headers[keys[0]] : undefined
}

export function readResponse(response: HubHttpResponse, expected: 200 | 201 | 204): HubResult<unknown> {
  const { status, body } = response
  if (!header(response, 'x-request-id')?.trim()
    || !header(response, 'cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store')) {
    return fail('protocol')
  }
  if (expected === 204 && status === 204) {
    return body === undefined ? ok(undefined) : fail('protocol')
  }
  if (header(response, 'content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('protocol')
  }
  if (status === expected) {
    return ok(body)
  }
  if (!object(body) || typeof body.message !== 'string' || body.details !== null) {
    return fail('protocol')
  }
  if (status === 401 && expected !== 201 && body.code === 'unauthorized'
    && header(response, 'www-authenticate')?.toLowerCase() === 'bearer') {
    return { ok: false, error: { kind: 'hub-error', status, code: 'unauthorized' } }
  }
  if (Object.prototype.hasOwnProperty.call(errors, status)) {
    const codes = errors[status as keyof typeof errors]
    const code = codes.find(code => code === body.code)
    if (code) {
      return { ok: false, error: { kind: 'hub-error', status, code } }
    }
  }
  return fail('protocol')
}

export function readUser(body: unknown): string | undefined {
  if (!object(body) || !object(body.user)) {
    return
  }
  const { id } = body.user
  if (typeof id === 'string' && id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    return id.toLowerCase()
  }
}

export interface Credential {
  readonly token: string
  readonly userId: string
  readonly expiresAtMs: number
}

export function readCredential(body: unknown, now: number): Credential | undefined {
  const userId = readUser(body)
  if (!userId || !object(body) || body.token_type !== 'Bearer' || typeof body.token !== 'string'
    || body.token.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(body.token)
    || typeof body.expires_at !== 'string' || body.expires_at.trim() !== body.expires_at
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(body.expires_at)) {
    return
  }
  const expiresAtMs = Date.parse(body.expires_at)
  if (expiresAtMs > now && new Date(expiresAtMs).toISOString().slice(0, 19) === body.expires_at.slice(0, 19)) {
    return { token: body.token, userId, expiresAtMs }
  }
}

export function validCode(code: unknown): code is string {
  if (typeof code !== 'string' || !code || code.length > 256
    || /[\x00-\x20\x7F-\x9F\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/.test(code)) {
    return false
  }
  let bytes = 0
  for (const ch of code) {
    const unit = ch.charCodeAt(0)
    if (ch.length === 1 && unit >= 0xD800 && unit <= 0xDFFF) {
      return false
    }
    if (ch.length === 2) {
      bytes += 4
    }
    else if (unit > 0x7FF) {
      bytes += 3
    }
    else {
      bytes += unit > 0x7F ? 2 : 1
    }
  }
  return bytes <= 256
}
