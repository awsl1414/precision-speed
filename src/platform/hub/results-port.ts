import type { HubSessionSnapshot } from './community-port.ts'
import type { HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
import { requestPolicy } from './transport.ts'

// 本人成绩出口与社区出口共用会话内核和唯一 Bearer，但路径、方法与头策略独立。
// 这里的校验必须在发送前完成：任何未列明的路径、查询、方法或头都直接拒绝，而不是降级为匿名。
export interface HubScopedResultsBinding {
  readonly pathPrefix: string
  readonly access: (route: {
    readonly method: HubHttpRequest['method']
    readonly path: string
    readonly query: string
    readonly body?: HubHttpRequest['body']
  }) => 'member' | undefined
}

// 对齐 features/history/hub-results-client.ts 的 OwnResultsRequest：path 是含应用根的完整 URL，
// query 是未编码的键值对。平台层只在这里把它转成单一 URL，避免业务层拼接查询串。
export interface HubResultsRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly path: string
  readonly query?: readonly (readonly [string, string])[]
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, string | number | boolean>>
}

export interface HubResultsPort {
  readonly appBase: string
  readonly environment: string
  readonly current: () => HubSessionSnapshot
  readonly onChange: (listener: () => void) => () => void
  readonly requestOnce: (session: HubSessionSnapshot, request: HubResultsRequest) => HubTask<HubHttpResponse>
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OPAQUE = /^[\w.-]{1,128}$/
// 回执动作枚举对齐 Hub 合同：旧的 consent-grant／consent-withdraw 已删除，新增 reporting 开关动作。
const RECEIPT_ACTION = /^(?:save|reporting|delete|publish|unpublish|claim)$/
const PRODUCT_PREFIX = '/precision-speed'

export function validResultsPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(prefix)
    && prefix.trim() === prefix && !/^\/(?:me|sessions)(?:\/|$)/.test(prefix)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}

function headersOf(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!record(value)) {
    return
  }
  const headers: Record<string, string> = {}
  for (const [name, field] of Object.entries(value)) {
    if (typeof field !== 'string') {
      return
    }
    headers[name] = field
  }
  return Object.freeze(headers)
}

function printableCursors(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7F) {
      return false
    }
  }
  return true
}

function validLimit(value: string): boolean {
  return /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 50
}

function validCursor(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && printableCursors(value)
}

interface EncodedQuery {
  readonly query: string
  readonly url: string
}

function encodeQuery(query: HubResultsRequest['query']): EncodedQuery | undefined {
  if (query === undefined) {
    return { query: '', url: '' }
  }
  if (!Array.isArray(query)) {
    return
  }
  const pairs: string[] = []
  for (const pair of query) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return
    }
    const [key, value] = pair
    if (typeof key !== 'string' || typeof value !== 'string') {
      return
    }
    if (key === 'limit') {
      if (!validLimit(value)) {
        return
      }
    }
    else if (key === 'cursor') {
      if (!validCursor(value)) {
        return
      }
    }
    else {
      return
    }
    pairs.push(`${key}=${encodeURIComponent(value)}`)
  }
  const joined = pairs.join('&')
  return { query: joined, url: joined ? `?${joined}` : '' }
}

function validBody(body: unknown): body is HubHttpRequest['body'] {
  return record(body) && Object.values(body).every(value => typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value)))
}

type RouteKind = 'list' | 'item' | 'publication-preview' | 'publication' | 'claim-previews' | 'claim' | 'receipt' | 'reporting'

function resultRoute(path: string, method: HubResultsRequest['method']): RouteKind | undefined {
  const segments = path.split('/')
  // ['', 'me', 'results', ...]
  if (segments[1] !== 'me' || segments[2] !== 'results') {
    return
  }
  const tail = segments.slice(3)
  if (tail.length === 0) {
    return method === 'GET' ? 'list' : undefined
  }
  if (tail[0] === 'reporting') {
    return tail.length === 1 && (method === 'GET' || method === 'PUT') ? 'reporting' : undefined
  }
  if (tail[0] === 'receipts') {
    return method === 'GET' && tail.length === 3 && RECEIPT_ACTION.test(tail[1]!) && OPAQUE.test(tail[2]!)
      ? 'receipt'
      : undefined
  }
  const id = tail[0]!
  if (!UUID_V4.test(id)) {
    return
  }
  if (tail.length === 1) {
    return method === 'GET' || method === 'DELETE' ? 'item' : undefined
  }
  if (tail.length !== 2) {
    return
  }
  switch (tail[1]) {
    case 'publication-preview':
      return method === 'GET' ? 'publication-preview' : undefined
    case 'publication':
      return method === 'PUT' || method === 'DELETE' ? 'publication' : undefined
    case 'claim-previews':
      return method === 'POST' ? 'claim-previews' : undefined
    case 'claim':
      return method === 'PUT' ? 'claim' : undefined
    default:
      return undefined
  }
}

/**
 * 校验并构造一次本人成绩请求。返回 undefined 表示该请求不属于已声明作用域，
 * 调用方必须把它当作不可用，而不是退成游客或其他出口。
 */
export function scopedResultsRequest(
  base: string,
  prefix: string,
  binding: HubScopedResultsBinding,
  kind: 'guest' | 'member',
  request: HubResultsRequest,
): HubHttpRequest | undefined {
  const { method, path, headers, body } = request
  const root = `${base}${prefix}`
  if (kind !== 'member' || typeof path !== 'string' || !path.startsWith(`${root}/`)
    || (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'DELETE')) {
    return
  }
  const relative = path.slice(root.length)
  // 业务层的 path 不带查询串；查询只经结构化 query 传入，避免两处拼接歧义。
  if (relative.includes('?')) {
    return
  }
  const route = resultRoute(relative, method)
  // 成绩路由统一位于应用根的 /precision-speed 下；绑定前缀与实际路径必须一致。
  if (!route || prefix !== PRODUCT_PREFIX) {
    return
  }

  const query = encodeQuery(request.query)
  if (!query || (route !== 'list' && query.query !== '')) {
    return
  }

  const supplied = headersOf(headers)
  if (supplied?.['Cache-Control'] !== 'no-store') {
    return
  }
  const output: Record<string, string> = { 'Cache-Control': 'no-store' }
  let json: HubHttpRequest['body']
  if (method === 'DELETE') {
    const revision = supplied['X-Expected-Revision']
    const publicationRevision = supplied['X-Expected-Publication-Revision']
    // 删除要么按私存版本，要么按公开版本，二者不能同时出现；两者都必须带动作键。
    if ((revision === undefined) === (publicationRevision === undefined)) {
      return
    }
    const key = supplied['Idempotency-Key']
    if (typeof key !== 'string' || !OPAQUE.test(key)) {
      return
    }
    output['Idempotency-Key'] = key
    if (revision !== undefined) {
      if (!OPAQUE.test(revision)) {
        return
      }
      output['X-Expected-Revision'] = revision
    }
    if (publicationRevision !== undefined) {
      if (!OPAQUE.test(publicationRevision)) {
        return
      }
      output['X-Expected-Publication-Revision'] = publicationRevision
    }
  }
  if (method === 'POST' || method === 'PUT') {
    const key = supplied['Idempotency-Key']
    if (typeof key !== 'string' || !OPAQUE.test(key)) {
      return
    }
    output['Idempotency-Key'] = key
    // 认领预览是空体 POST；其余写动作必须带 JSON 正文。
    if (route === 'claim-previews') {
      if (body !== undefined || supplied['Content-Type'] !== undefined) {
        return
      }
    }
    else {
      if (supplied['Content-Type'] !== 'application/json' || !validBody(body)) {
        return
      }
      json = Object.freeze({ ...body })
      output['Content-Type'] = 'application/json'
    }
  }
  else if (body !== undefined) {
    return
  }
  // 除上述合同头外，任何额外应用头（尤其 Authorization/Cookie）都不能借用本出口。
  const contract = new Set(Object.keys(output))
  if (Object.keys(supplied).some(name => !contract.has(name))) {
    return
  }

  const permitted = binding.access(Object.freeze({
    method,
    path: relative,
    query: query.query,
    ...(json && { body: json }),
  }))
  if (permitted !== 'member') {
    return
  }

  return Object.freeze({
    url: `${path}${query.url}`,
    method,
    ...requestPolicy,
    headers: Object.freeze(output),
    ...(json && { body: json }),
  })
}
