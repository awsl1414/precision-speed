import type { HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
import { probeCapability, readRetryAfterSeconds } from './contract.ts'
import { responseHeader } from './protocol.ts'
import { requestPolicy } from './transport.ts'

// 设计文件：`POST /precision-speed/guest-credentials` 是匿名安全动作，无正文、无账号头，
// 携带动作头反而按 `422 invalid_input` 拒绝。当前后端仍可能回 404，按「能力未交付」
// 降级为「游客仅本机保存」，不重试；后端落地后 404 变成 201，前端不需要改判定。
export interface GuestCredentialTransport {
  readonly requestOnce: (request: HubHttpRequest) => HubTask<HubHttpResponse>
}

export interface GuestCredential {
  readonly guestToken: string
  readonly expiresAtMs: number
}

export type GuestCredentialOutcome
  = | { readonly kind: 'issued', readonly credential: GuestCredential }
    | { readonly kind: 'absent' | 'not-implemented' }
    | { readonly kind: 'rate-limited', readonly retryAfterSeconds?: number }
    | { readonly kind: 'unavailable' | 'protocol' | 'cancelled' }

export function guestCredentialRequest(base: string): HubHttpRequest {
  return {
    url: `${base}/precision-speed/guest-credentials`,
    method: 'POST',
    ...requestPolicy,
    headers: { 'Cache-Control': 'no-store' },
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readIssued(body: unknown, now: number): GuestCredential | undefined {
  if (!record(body) || typeof body.guestToken !== 'string' || !body.guestToken
    || body.guestToken.length > 4096 || body.guestToken.trim() !== body.guestToken) {
    return
  }
  const expiresAtMs = body.expiresAtMs
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now) {
    return
  }
  return { guestToken: body.guestToken, expiresAtMs }
}

function classify(response: HubHttpResponse, now: number): GuestCredentialOutcome {
  const capability = probeCapability(response.status)
  if (capability !== 'available') {
    return { kind: capability === 'absent' ? 'absent' : 'not-implemented' }
  }
  if (response.status === 201) {
    const credential = readIssued(response.body, now)
    return credential ? { kind: 'issued', credential } : { kind: 'protocol' }
  }
  if (response.status === 429) {
    const retryAfterSeconds = readRetryAfterSeconds(responseHeader(response, 'retry-after'))
    return retryAfterSeconds === undefined ? { kind: 'rate-limited' } : { kind: 'rate-limited', retryAfterSeconds }
  }
  if (response.status === 503) {
    return { kind: 'unavailable' }
  }
  return { kind: 'protocol' }
}

export function issueGuestCredential(
  transport: GuestCredentialTransport,
  base: string,
  now: number = Date.now(),
): HubTask<GuestCredentialOutcome> {
  const task = transport.requestOnce(guestCredentialRequest(base))
  return {
    result: task.result.then(response => classify(response, now), () => ({ kind: 'unavailable' as const })),
    cancel: task.cancel,
  }
}

/**
 * 游客路径的降级判定：端点不存在或能力未交付时，本轮只能本机保存。
 * 页面据此隐藏「上传到云端」入口，而不是弹错误。
 */
export function guestUploadAvailable(outcome: GuestCredentialOutcome): boolean {
  return outcome.kind === 'issued'
}
