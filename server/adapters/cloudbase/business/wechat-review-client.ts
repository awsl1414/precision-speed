export interface WechatReviewOptions {
  appId: string
  appSecret?: string | undefined
  fetch?: typeof globalThis.fetch | undefined
  now?: (() => number) | undefined
  timeoutMs?: number
}

interface Token {
  value: string
  expiresAtMs: number
}

type ReviewPath = '/wxa/msg_sec_check' | '/wxa/media_check_async'

const apiOrigin = 'https://api.weixin.qq.com'
const credentialErrors = new Set([40001, 40014, 42001])

export function wechatResponseObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function hasWechatValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isCredentialRejection(path: ReviewPath, response: Record<string, unknown> | undefined) {
  return typeof response?.errcode === 'number' && credentialErrors.has(response.errcode)
    && (path === '/wxa/msg_sec_check' || response.trace_id === undefined)
}

export function createWechatReviewClient({
  appId,
  appSecret,
  fetch = globalThis.fetch,
  now = Date.now,
  timeoutMs = 2500,
}: WechatReviewOptions) {
  let cachedToken: Token | undefined
  let pendingToken: Promise<Token | undefined> | undefined

  async function post(url: URL, body: object) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
    return response.ok ? wechatResponseObject(await response.json()) : undefined
  }

  async function fetchToken(): Promise<Token | undefined> {
    const startedAtMs = now()
    const response = await post(new URL('/cgi-bin/stable_token', apiOrigin), {
      grant_type: 'client_credential',
      appid: appId,
      secret: appSecret,
      force_refresh: false,
    })
    if (!response || (response.errcode !== undefined && response.errcode !== 0)) {
      return undefined
    }
    const { access_token: value, expires_in: lifetime } = response
    if (!hasWechatValue(value) || typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime * 1000) || lifetime <= 0) {
      return undefined
    }
    const lifetimeMs = lifetime * 1000
    const expiresAtMs = startedAtMs + lifetimeMs - Math.min(30_000, lifetimeMs / 10)
    if (expiresAtMs <= now()) {
      return undefined
    }
    return { value, expiresAtMs }
  }

  async function token() {
    if (cachedToken && cachedToken.expiresAtMs > now()) {
      return cachedToken
    }
    pendingToken ??= fetchToken().then((token) => {
      cachedToken = token
      return token
    }).finally(() => {
      pendingToken = undefined
    })
    return pendingToken
  }

  function check(credential: Token, path: ReviewPath, body: object) {
    const url = new URL(apiOrigin)
    url.pathname = path
    url.searchParams.set('access_token', credential.value)
    return post(url, body)
  }

  return async function requestReview(path: ReviewPath, body: object) {
    const credential = await token()
    if (!credential) {
      return undefined
    }
    const result = await check(credential, path, body)
    if (!isCredentialRejection(path, result)) {
      return result
    }

    // 并行审核可能已经完成刷新，迟到的旧凭证错误不能清除新缓存。
    if (cachedToken === credential) {
      cachedToken = undefined
    }
    const refreshed = await token()
    const retried = refreshed && await check(refreshed, path, body)
    if (cachedToken === refreshed && isCredentialRejection(path, retried)) {
      cachedToken = undefined
    }
    return retried
  }
}
