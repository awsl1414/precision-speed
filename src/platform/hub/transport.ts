import { readAppSegment, readHttpsOrigin } from './origin.ts'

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

/**
 * 应用根：`https://{host}/api/v1/apps/{app}`。origin 与 app 段各由唯一的解析函数判定，
 * 这里只负责拼接，不再对同一串地址做第二次格式检查。
 */
export function appBase(origin: unknown, app: unknown): string | undefined {
  const source = readHttpsOrigin(origin)
  const segment = readAppSegment(app)
  if (source && segment) {
    return `${source}/api/v1/apps/${segment}`
  }
}

export type SessionCall = { readonly kind: 'login', readonly code: string }
  | { readonly kind: 'me' | 'revoke', readonly token: string }

export const requestPolicy = Object.freeze({ cache: 'no-store', redirect: 'error', retries: 0, credentials: 'omit' } as const)

/**
 * 平台鉴权路由（相对应用根）：`POST /platform/auth/sessions`、「GET `/platform/auth/me`」与
 * `DELETE /platform/auth/sessions/current`。
 *
 * 设计文件把创建会话列为「必须带 `Idempotency-Key`」的 POST，因此登录请求由调用方传入
 * 规范小写 UUID v4 动作键；缺键时不发请求，调用方据此判定不可用。
 */
export function sessionRequest(base: string, call: SessionCall, actionKey?: string): HubHttpRequest {
  if (call.kind === 'login') {
    return {
      ...requestPolicy,
      url: `${base}/platform/auth/sessions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Idempotency-Key': actionKey ?? '' },
      body: { code: call.code },
    }
  }
  return {
    ...requestPolicy,
    url: `${base}/platform/auth/${call.kind === 'me' ? 'me' : 'sessions/current'}`,
    method: call.kind === 'me' ? 'GET' : 'DELETE',
    headers: { 'Authorization': `Bearer ${call.token}`, 'Cache-Control': 'no-store' },
  }
}
