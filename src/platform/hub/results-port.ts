import type { HubSessionSnapshot } from './community-port.ts'
import type { HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
import { isCanonicalIdempotencyKey, PUBLICATION_REVISION_HEADER, RESULT_REVISION_HEADER } from './contract.ts'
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
// 保存正文的 `summary` 是扁平原件对象，所以正文值允许一层扁平对象，其余写动作仍是标量。
export type HubResultsBodyValue = string | number | boolean | Readonly<Record<string, string | number>>

export interface HubResultsRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly path: string
  readonly query?: readonly (readonly [string, string])[]
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, HubResultsBodyValue>>
}

export interface HubResultsPort {
  readonly appBase: string
  readonly environment: string
  readonly current: () => HubSessionSnapshot
  readonly onChange: (listener: () => void) => () => void
  /**
   * 当前成员凭证的确切到期时刻。上报端口据此给原轮授权定一个可信终止点，不自己推测有效期；
   * 缺该能力或没有凭证时返回 undefined，调用方必须闭锁而不是按永不失效处理。
   */
  readonly credentialExpiresAtMs?: () => number | undefined
  readonly requestOnce: (session: HubSessionSnapshot, request: HubResultsRequest) => HubTask<HubHttpResponse>
  /**
   * 游客档位的成绩出站：只在当前快照确实是 `guest` 时放行，按同一套路径/查询/头策略校验，
   * 并在最终出站时绑定 `Authorization: PrecisionGuest <token>`。
   *
   * 令牌是调用方持有的上报专用凭证，不是会话身份：这里不读写会话凭据，也不因 401 关闭成员会话。
   * 401 原样交回调用方处理（重签一次），因为游客令牌失效不等于会话失效。
   * 缺该能力时游客路径整体闭锁，调用方必须保持只本机保存。
   */
  readonly requestAsGuest?: (token: string, request: HubResultsRequest) => HubTask<HubHttpResponse>
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OPAQUE = /^[\w.-]{1,128}$/
// 回执动作枚举对齐 Hub 合同：旧的 consent-grant／consent-withdraw 与用户级 reporting 开关都已删除，
// 是否保存成绩由 Hub 部署配置决定，客户端没有对应的读写路由。
const RECEIPT_ACTION = /^(?:save|delete|publish|unpublish|claim)$/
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

const SAVE_BODY_KEYS = new Set(['summary', 'intent'])

/**
 * 保存正文只允许 `summary`（扁平、全标量）与可选的 `intent`。
 * 旧同意字段是未知字段，带之即 422，所以在出站前先拦。
 */
function validSaveBody(body: unknown): body is Readonly<Record<string, HubResultsBodyValue>> {
  if (!record(body) || !Object.keys(body).includes('summary')
    || Object.keys(body).some(key => !SAVE_BODY_KEYS.has(key))) {
    return false
  }
  const intent = body.intent
  if (intent !== undefined && intent !== 'auto' && intent !== 'explicit') {
    return false
  }
  const summary = body.summary
  return record(summary) && Object.values(summary).every(value => typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value)))
}

type RouteKind = 'list' | 'item' | 'save' | 'publication-preview' | 'publication' | 'claim-preview' | 'claim' | 'receipt'

// 契约 1.3：成绩路由分两档认证。`A/G` 档同时接受 `Authorization: Bearer` 与
// `Authorization: PrecisionGuest`；`A` 档（公开预览、发布/撤回、认领预览与认领）只接受成员会话。
// 客户端只把游客令牌用在测速上报这两条路上（保存与查询原 save 回执），
// 所以这里按最小权限只放行 save / receipt，不放开列表、详情、删除等 A/G 读删路由。
const GUEST_ROUTES: ReadonlySet<RouteKind> = new Set<RouteKind>(['save', 'receipt'])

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
    if (method === 'GET' || method === 'DELETE') {
      return 'item'
    }
    // 保存用路径上的 resultId 作幂等键，不带 `Idempotency-Key`。
    return method === 'PUT' ? 'save' : undefined
  }
  if (tail.length !== 2) {
    return
  }
  switch (tail[1]) {
    case 'publication-preview':
      return method === 'GET' ? 'publication-preview' : undefined
    case 'publication':
      return method === 'PUT' || method === 'DELETE' ? 'publication' : undefined
    case 'claim-preview':
      return method === 'POST' ? 'claim-preview' : undefined
    case 'claim':
      return method === 'PUT' ? 'claim' : undefined
    default:
      return undefined
  }
}

/**
 * 校验并构造一次本人成绩请求。返回 undefined 表示该请求不属于已声明作用域，
 * 调用方必须把它当作不可用，而不是退成游客或其他出口。
 *
 * `kind` 是本次出站使用的认证档位，不是当前会话状态：`member` 走成员范围策略，
 * `guest` 只放行 `A/G` 档路由。两者都不在这里加认证头——头由调用方在最终出站时绑定。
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
  if (typeof path !== 'string' || !path.startsWith(`${root}/`)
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
  if (kind === 'guest' && !GUEST_ROUTES.has(route)) {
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
    const resultRevision = supplied[RESULT_REVISION_HEADER]
    const publicationRevision = supplied[PUBLICATION_REVISION_HEADER]
    // 删除要么按私存版本，要么按公开版本，二者不能同时出现；两者都必须带动作键。
    if ((resultRevision === undefined) === (publicationRevision === undefined)) {
      return
    }
    const key = supplied['Idempotency-Key']
    if (!isCanonicalIdempotencyKey(key)) {
      return
    }
    output['Idempotency-Key'] = key
    if (resultRevision !== undefined) {
      if (!OPAQUE.test(resultRevision)) {
        return
      }
      output[RESULT_REVISION_HEADER] = resultRevision
    }
    if (publicationRevision !== undefined) {
      if (!OPAQUE.test(publicationRevision)) {
        return
      }
      output[PUBLICATION_REVISION_HEADER] = publicationRevision
    }
  }
  else if (route === 'save') {
    // 契约 3.3：保存正文是 `{ summary, intent }`；幂等键是路径上的 resultId，
    // 因此不要求也不接受 `Idempotency-Key`。
    if (supplied['Idempotency-Key'] !== undefined) {
      return
    }
    if (supplied['Content-Type'] !== 'application/json' || !validSaveBody(body)) {
      return
    }
    json = Object.freeze({ ...body })
    output['Content-Type'] = 'application/json'
  }
  else if (route === 'claim-preview') {
    // 设计文件把认领预览列为「必须带 `Idempotency-Key`」的 POST，正文仍为空。
    const key = supplied['Idempotency-Key']
    if (!isCanonicalIdempotencyKey(key)) {
      return
    }
    output['Idempotency-Key'] = key
    if (body !== undefined || supplied['Content-Type'] !== undefined) {
      return
    }
  }
  else if (method === 'POST' || method === 'PUT') {
    // 其余写动作（发布、确认认领）必须带动作键与 JSON 正文。
    const key = supplied['Idempotency-Key']
    if (!isCanonicalIdempotencyKey(key)) {
      return
    }
    output['Idempotency-Key'] = key
    if (supplied['Content-Type'] !== 'application/json' || !validBody(body)) {
      return
    }
    json = Object.freeze({ ...body })
    output['Content-Type'] = 'application/json'
  }
  else if (body !== undefined) {
    return
  }
  // 除上述合同头外，任何额外应用头（尤其 Authorization/Cookie）都不能借用本出口。
  const contract = new Set(Object.keys(output))
  if (Object.keys(supplied).some(name => !contract.has(name))) {
    return
  }

  // 绑定只描述成员范围策略；游客档位按上表的认证分档判定，不借用成员策略。
  if (kind === 'member') {
    const permitted = binding.access(Object.freeze({
      method,
      path: relative,
      query: query.query,
      ...(json && { body: json }),
    }))
    if (permitted !== 'member') {
      return
    }
  }

  return Object.freeze({
    url: `${path}${query.url}`,
    method,
    ...requestPolicy,
    headers: Object.freeze(output),
    ...(json && { body: json }),
  })
}
