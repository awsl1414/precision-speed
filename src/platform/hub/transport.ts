export interface HubTask<T> {
  readonly result: Promise<T>
  cancel: () => void
}

/**
 * 写请求负载的值类型：文字/数字/布尔、有序 ID 列表（图片）、有序扁平对象列表
 * （配图预留的 `images[]`）与扁平对象（测速附件）。具体允许哪些键由宿主页面路由的
 * 白名单决定，这里只描述可承载的形状，不引入第三层嵌套。
 */
export type HubBodyValue = string | number | boolean
  | readonly (string | Readonly<Record<string, string | number>>)[]
  | Readonly<Record<string, string | number>>

export interface HubHttpRequest {
  readonly url: string
  readonly method: 'POST' | 'GET' | 'PUT' | 'DELETE'
  readonly headers: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, HubBodyValue>>
  readonly cache: 'no-store'
  readonly redirect: 'error'
  readonly retries: 0
  readonly credentials: 'omit'
}

export interface HubHttpResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body?: unknown
}

export interface HubSessionHost {
  readonly requestOnce: (request: HubHttpRequest) => HubTask<HubHttpResponse>
  readonly requestLoginCode: () => HubTask<string>
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function appBase(origin: unknown, app: unknown): string | undefined {
  if (typeof origin !== 'string' || typeof app !== 'string' || app.length > 63
    || app.trim() !== app || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(app)) {
    return
  }
  const match = /^https:\/\/([a-z\d.-]+)(?::([1-9]\d{0,4}))?\/?$/i.exec(origin)
  if (!match || match[0] !== origin) {
    return
  }
  const hostname = match[1].toLowerCase()
  const names = hostname.split('.')
  const finalLabel = names[names.length - 1]
  const port = match[2] ? Number(match[2]) : 443
  if (hostname.length > 253 || names.length < 2 || !names.every(name => DNS_LABEL.test(name))
    || !/^[a-z]/.test(finalLabel) || /^0x[0-9a-f]+$/.test(finalLabel) || port > 65535) {
    return
  }
  return `https://${hostname}${port === 443 ? '' : `:${port}`}/api/v1/apps/${app}`
}

export type SessionCall = { readonly kind: 'login', readonly code: string }
  | { readonly kind: 'me' | 'revoke', readonly token: string }

export const requestPolicy = Object.freeze({ cache: 'no-store', redirect: 'error', retries: 0, credentials: 'omit' } as const)

export function sessionRequest(base: string, call: SessionCall): HubHttpRequest {
  if (call.kind === 'login') {
    return {
      ...requestPolicy,
      url: `${base}/sessions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: { code: call.code },
    }
  }
  return {
    ...requestPolicy,
    url: `${base}${call.kind === 'me' ? '/me' : '/sessions/current'}`,
    method: call.kind === 'me' ? 'GET' : 'DELETE',
    headers: { 'Authorization': `Bearer ${call.token}`, 'Cache-Control': 'no-store' },
  }
}
