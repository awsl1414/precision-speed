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
  const pendingTokens = new Map<number, Promise<Token | undefined>>()

  async function post(url: URL, body: object, stopAtMs: number) {
    const remainingMs = Math.floor(Math.min(timeoutMs, stopAtMs - now()))
    if (!Number.isSafeInteger(remainingMs) || remainingMs <= 0) {
      return undefined
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(remainingMs),
      redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      return undefined
    }
    const result = wechatResponseObject(await response.json())
    return now() < stopAtMs ? result : undefined
  }

  async function fetchToken(stopAtMs: number): Promise<Token | undefined> {
    const startedAtMs = now()
    const response = await post(new URL('/cgi-bin/stable_token', apiOrigin), {
      grant_type: 'client_credential',
      appid: appId,
      secret: appSecret,
      force_refresh: false,
    }, stopAtMs)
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

  async function token(stopAtMs: number) {
    if (cachedToken && cachedToken.expiresAtMs > now()) {
      return cachedToken
    }
    let pending = pendingTokens.get(stopAtMs)
    if (!pending) {
      pending = fetchToken(stopAtMs).then((token) => {
        if (token) {
          cachedToken = token
        }
        return token
      }).finally(() => {
        pendingTokens.delete(stopAtMs)
      })
      pendingTokens.set(stopAtMs, pending)
    }
    return pending
  }

  function check(credential: Token, path: ReviewPath, body: object, stopAtMs: number) {
    const url = new URL(apiOrigin)
    url.pathname = path
    url.searchParams.set('access_token', credential.value)
    return post(url, body, Math.min(stopAtMs, credential.expiresAtMs))
  }

  return async function requestReview(path: ReviewPath, body: object, stopAtMs = Number.MAX_SAFE_INTEGER) {
    const credential = await token(stopAtMs)
    if (!credential) {
      return undefined
    }
    const result = await check(credential, path, body, stopAtMs)
    if (!isCredentialRejection(path, result)) {
      return result
    }

    // 并行审核可能已经完成刷新，迟到的旧凭证错误不能清除新缓存。
    if (cachedToken === credential) {
      cachedToken = undefined
    }
    const refreshed = await token(stopAtMs)
    const retried = refreshed && await check(refreshed, path, body, stopAtMs)
    if (cachedToken === refreshed && isCredentialRejection(path, retried)) {
      cachedToken = undefined
    }
    return retried
  }
}
