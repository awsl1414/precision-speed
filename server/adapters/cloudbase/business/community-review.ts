import type { CommunityDependencies } from '../../../modules/community/index.ts'

type ReviewInput = Parameters<CommunityDependencies['reviewText']>[1]
type ReviewDecision = Awaited<ReturnType<CommunityDependencies['reviewText']>>

export interface WechatTextReviewOptions {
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

const apiOrigin = 'https://api.weixin.qq.com'
const credentialErrors = new Set([40001, 40014, 42001])

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

export function createWechatTextReviewer({
  appId,
  appSecret,
  fetch = globalThis.fetch,
  now = Date.now,
  timeoutMs = 2500,
}: WechatTextReviewOptions) {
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
    return response.ok ? object(await response.json()) : undefined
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
    if (!nonEmpty(value) || typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime * 1000) || lifetime <= 0) {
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

  async function check(credential: Token, openId: string, input: ReviewInput) {
    const url = new URL('/wxa/msg_sec_check', apiOrigin)
    url.searchParams.set('access_token', credential.value)
    return post(url, {
      version: 2,
      scene: input.kind === 'replyBody' ? 2 : 3,
      openid: openId,
      content: input.text,
    })
  }

  return async function reviewText(openId: string | null, input: ReviewInput): Promise<ReviewDecision> {
    if (!nonEmpty(appSecret) || !nonEmpty(openId)) {
      return 'unavailable'
    }
    try {
      const credential = await token()
      if (!credential) {
        return 'unavailable'
      }
      let result = await check(credential, openId, input)
      if (typeof result?.errcode === 'number' && credentialErrors.has(result.errcode)) {
        // 并行审核可能已经完成刷新，迟到的旧凭证错误不能清除新缓存。
        if (cachedToken === credential) {
          cachedToken = undefined
        }
        const refreshed = await token()
        result = refreshed && await check(refreshed, openId, input)
        if (cachedToken && cachedToken === refreshed && typeof result?.errcode === 'number' && credentialErrors.has(result.errcode)) {
          cachedToken = undefined
        }
      }
      if (result?.errcode === 87014) {
        return 'rejected'
      }
      if (result?.errcode === 0) {
        const suggest = object(result.result)?.suggest
        if (suggest === 'pass') {
          return 'pass'
        }
        if (suggest === 'review' || suggest === 'risky') {
          return 'rejected'
        }
      }
      return 'unavailable'
    }
    catch {
      return 'unavailable'
    }
  }
}
