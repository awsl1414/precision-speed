import type { HubBodyValue, HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
import { isPrintableActionKey } from './contract.ts'
import { requestPolicy } from './transport.ts'

export type HubSessionSnapshot = { readonly generation: number, readonly kind: 'guest' | 'unavailable' }
  | { readonly generation: number, readonly kind: 'member', readonly userId: string }

export type HubCommunityTermination = 'unauthorized' | 'invalid-401'

export interface HubCommunityPort {
  readonly appBase: string
  readonly environment: string
  readonly current: () => HubSessionSnapshot
  readonly onChange: (listener: () => void) => () => void
  readonly requestOnce: (
    session: HubSessionSnapshot,
    request: HubHttpRequest,
    onTermination?: (reason: HubCommunityTermination) => void,
  ) => HubTask<HubHttpResponse>
  /**
   * 当前会话的出站授权头（唯一 Bearer）；无会话或正在切换时 undefined。
   *
   * 只为「绕开 `requestOnce` 的宿主上传 API」而存在：`wx.uploadFile` 由小程序宿主直接发
   * 请求，不经过这里，因此拿不到内核注入的 Authorization，Hub 的私有上传入口要求
   * `security: sessionBearer` 时就会 401。令牌仍然只在平台层流转，不给业务层持有。
   *
   * **这不是通用令牌出口。** 任何能走 `requestOnce` 的请求都必须走它——它负责 scoped 校验、
   * 会话代次核对、3xx/超长响应拒绝和 401 终止。只有像 `wx.uploadFile` 这种宿主自己发请求、
   * 无法套用 `requestOnce` 的通道才允许取这里的头，且取用方必须留在平台层。
   * 在别处调用会把「令牌不出平台层」这条边界一点点磨掉。
   */
  readonly authorizationHeaders?: () => Readonly<Record<string, string>> | undefined
}

export interface HubCommunityBinding {
  readonly environment: string
  readonly pathPrefix: string
  readonly access: (route: {
    readonly method: HubHttpRequest['method']
    readonly path: string
    readonly query: string
    readonly body?: HubHttpRequest['body']
  }) => 'public' | 'member' | undefined
  /**
   * 该路由是否需要动作键 `Idempotency-Key`。省略时所有 POST 都必须带；
   * 当前只有 POST（预留、发帖、修订、回复、举报、图票签发）需要动作键。
   * PUT 不以动作键幂等，用路径上的资源 ID。DELETE 分两类：`posts/{postId}`、
   * `replies/{replyId}` 与 `me/images/{imageId}` 契约要求 `Idempotency-Key`；
   * 草稿图片取消以路径上的 `imageId` 为准。帖子删除另需 `X-Expected-Revision`。
   * 契约已删除客户端动作时间头，这里不再校验或转发 `X-Mutation-Started-At-Ms`。
   */
  readonly requiresAction?: (route: {
    readonly method: HubHttpRequest['method']
    readonly path: string
  }) => boolean
  /** 无正文 DELETE 是否必须带 `X-Expected-Revision`（帖子与回复删除）。 */
  readonly requiresRevision?: (route: {
    readonly method: HubHttpRequest['method']
    readonly path: string
  }) => boolean
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7F) {
      return true
    }
  }
  return false
}

function canonicalComponent(wire: string, segment: boolean): boolean {
  const value = decodeURIComponent(wire)
  return !!value && encodeURIComponent(value) === wire && !hasControlCharacters(value)
    // 拒绝二次解码和路径归一化歧义，同时保留 R7 按段编码的普通 ID。
    && (!segment || (!/\\|%[0-9a-f]{2}/i.test(value) && !value.split('/').some(part => part === '.' || part === '..')))
}

export function validCommunityPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(prefix)
    && prefix.trim() === prefix && !/^\/(?:me|sessions)(?:\/|$)/.test(prefix)
}

function snapshotRecord(input: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype) {
    return
  }
  const fields: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (!field?.enumerable || !('value' in field) || key === '__proto__' || key === 'toJSON') {
      return
    }
    fields[key] = field.value
  }
  return Object.freeze(fields)
}

function flatRecord(input: unknown): Record<string, string | number> | undefined {
  const record = snapshotRecord(input)
  if (!record) {
    return
  }
  const values: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
      values[key] = value
    }
    else {
      return
    }
  }
  return Object.freeze(values)
}

function topicEntry(input: unknown): Readonly<Record<string, string | number>> | undefined {
  const record = snapshotRecord(input)
  if (!record || !Object.keys(record).length) {
    return
  }
  const values: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === '__proto__' || key === 'toJSON' || !(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
      return
    }
    values[key] = value
  }
  return Object.freeze(values)
}

/**
 * 写请求负载的值形状：文字/数字/布尔、有序标量或扁平对象列表（话题项、配图预留的
 * `images[]`）与扁平原件对象（测速附件）。数组与嵌套对象都复制并冻结，
 * 避免在途请求读到调用方之后的修改。具体允许哪些键仍由宿主路由白名单决定。
 */
function snapshotBodyValue(input: unknown): HubBodyValue | undefined {
  if (typeof input === 'string' || (typeof input === 'number' && Number.isFinite(input))) {
    return input
  }
  if (Array.isArray(input)) {
    const items: (string | Readonly<Record<string, string | number>>)[] = []
    for (const item of input) {
      if (typeof item === 'string') {
        items.push(item)
        continue
      }
      const entry = topicEntry(item)
      if (!entry) {
        return
      }
      items.push(entry)
    }
    return Object.freeze(items)
  }
  const flat = flatRecord(input)
  return flat ? Object.freeze(flat) : undefined
}

function snapshotBody(input: unknown): HubHttpRequest['body'] | undefined {
  const record = snapshotRecord(input)
  if (!record) {
    return
  }
  const body: Record<string, HubBodyValue> = {}
  for (const [key, value] of Object.entries(record)) {
    const snapshot = snapshotBodyValue(value)
    if (snapshot === undefined) {
      return
    }
    body[key] = snapshot
  }
  return Object.freeze(body)
}

function requestPath(tail: string): { path: string, query: string } | undefined {
  const split = tail.indexOf('?')
  const path = split < 0 ? tail : tail.slice(0, split)
  const query = split < 0 ? '' : tail.slice(split + 1)
  if (!path.slice(1).split('/').every(segment => canonicalComponent(segment, true))) {
    return
  }
  if (split >= 0) {
    const keys = new Set<string>()
    for (const pair of query.split('&')) {
      const [key, value, extra] = pair.split('=')
      if (!/^[a-z][a-zA-Z0-9]*$/.test(key) || key.trim() !== key || keys.has(key)
        || value === undefined || extra !== undefined || !canonicalComponent(value, false)) {
        return
      }
      keys.add(key)
    }
  }
  return { path, query }
}

export function scopedRequest(
  base: string,
  prefix: string,
  binding: Pick<HubCommunityBinding, 'access' | 'requiresAction' | 'requiresRevision'>,
  kind: 'guest' | 'member',
  input: HubHttpRequest,
): HubHttpRequest | undefined {
  const { access } = binding
  const { url, method, headers, body, cache, redirect, retries, credentials } = input
  const root = `${base}${prefix}`
  if (typeof url !== 'string' || !url.startsWith(`${root}/`)
    || (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'DELETE')
    || cache !== requestPolicy.cache || redirect !== requestPolicy.redirect
    || retries !== requestPolicy.retries || credentials !== requestPolicy.credentials) {
    return
  }
  const route = requestPath(url.slice(root.length))
  if (!route) {
    return
  }

  const supplied = snapshotRecord(headers)
  if (supplied?.['Cache-Control'] !== 'no-store') {
    return
  }
  const output: Record<string, string> = { 'Cache-Control': 'no-store' }
  if (method === 'POST') {
    const key = supplied['Idempotency-Key']
    if (binding.requiresAction?.({ method, path: route.path }) === false) {
      // 不需要动作键的 POST：带了反而说明调用方弄错了路由。
      if (key !== undefined) {
        return
      }
    }
    else {
      // 动作键由 `createActionKey` 铸成规范小写 UUID v4；这里只把形状白名单收敛到可打印 ASCII。
      if (kind !== 'member' || !isPrintableActionKey(key)) {
        return
      }
      output['Idempotency-Key'] = key
    }
  }
  if (method === 'DELETE') {
    // 删除的前置条件按路由定义，不能一概而论。契约逐条列明（`api-design.yaml` / `openapi.json`）：
    //
    //   DELETE posts/{postId}                         Idempotency-Key 必需 + X-Expected-Revision 必需
    //   DELETE replies/{replyId}                      Idempotency-Key 必需，无版本前置条件
    //   DELETE me/images/{imageId}                    Idempotency-Key 必需，无版本前置条件
    //   DELETE me/drafts/{draftId}/images/{imageId}   两者都不要，以路径上的 imageId 为幂等键
    //
    // 所以「无正文 DELETE 走版本头、不要动作键」是错的前提：只有草稿图片取消符合它。
    // 这里按调用方提供的转发；缺键的路由由 Hub 判 422，不在此处强制，否则会误杀取消。
    const actionKey = supplied['Idempotency-Key']
    if (actionKey !== undefined) {
      if (kind !== 'member' || !isPrintableActionKey(actionKey)) {
        return
      }
      output['Idempotency-Key'] = actionKey
    }
    if (binding.requiresRevision?.({ method, path: route.path })) {
      // 无正文 DELETE 把版本前置条件放请求头；动作键与版本是独立前置条件，不能互相代替。
      // 契约对这类路由同时要求 `Idempotency-Key`，缺键就本地拦下：放它出站只会换回
      // 一个 422，页面只能显示「暂时无法完成操作」，既查不到原因也白跑一趟。
      if (actionKey === undefined) {
        return
      }
      const revision = supplied['X-Expected-Revision']
      if (!isPrintableActionKey(revision)) {
        return
      }
      output['X-Expected-Revision'] = revision
    }
  }
  let json: HubHttpRequest['body']
  if (method === 'POST' || method === 'PUT') {
    // PUT（配图就绪、预留完成）用路径 ID 作幂等键，只接受 JSON 正文。
    const data = snapshotBody(body)
    if (supplied['Content-Type'] !== 'application/json' || !data) {
      return
    }
    json = data
    output['Content-Type'] = 'application/json'
  }
  else if (body !== undefined) {
    return
  }
  if (Object.keys(supplied).some(key => !Object.keys(output).includes(key))) {
    return
  }
  const permitted = access(Object.freeze({ method, ...route, ...(json && { body: json }) }))
  if (permitted === 'public' || (permitted === 'member' && kind === 'member')) {
    return { url, method, ...requestPolicy, headers: output, ...(json && { body: json }) }
  }
}
