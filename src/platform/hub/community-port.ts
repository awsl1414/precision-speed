import type { HubBodyValue, HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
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
   * 该路由是否需要动作头（`Idempotency-Key` 与 `X-Mutation-Started-At-Ms`）。
   * 省略时所有非 GET 都必须带；图票签发是唯一无动作头的写入口（每次都是新签发）。
   */
  readonly requiresAction?: (route: {
    readonly method: HubHttpRequest['method']
    readonly path: string
  }) => boolean
}

function canonicalComponent(wire: string, segment: boolean): boolean {
  const value = decodeURIComponent(wire)
  return !!value && encodeURIComponent(value) === wire && !/[\x00-\x1F\x7F]/.test(value)
    // 拒绝二次解码和路径归一化歧义，同时保留 R7 按段编码的普通 ID。
    && (!segment || (!/\\|%[0-9a-f]{2}/i.test(value) && !value.split('/').some(part => part === '.' || part === '..')))
}

export function validCommunityPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(prefix)
    && prefix.trim() === prefix && !/^\/(?:me|sessions)(?:\/|$)/.test(prefix)
}

function snapshotRecord(input: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype) { return }
  const fields: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (!field?.enumerable || !('value' in field) || key === '__proto__' || key === 'toJSON') { return }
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
  if (!path.slice(1).split('/').every(segment => canonicalComponent(segment, true))) { return }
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
  binding: Pick<HubCommunityBinding, 'access' | 'requiresAction'>,
  kind: 'guest' | 'member',
  input: HubHttpRequest,
): HubHttpRequest | undefined {
  const { access } = binding
  const { url, method, headers, body, cache, redirect, retries, credentials } = input
  const root = `${base}${prefix}`
  if (typeof url !== 'string' || !url.startsWith(`${root}/`)
    || (method !== 'GET' && method !== 'POST' && method !== 'DELETE')
    || cache !== requestPolicy.cache || redirect !== requestPolicy.redirect
    || retries !== requestPolicy.retries || credentials !== requestPolicy.credentials) {
    return
  }
  const route = requestPath(url.slice(root.length))
  if (!route) { return }

  const supplied = snapshotRecord(headers)
  if (supplied?.['Cache-Control'] !== 'no-store') { return }
  const output: Record<string, string> = { 'Cache-Control': 'no-store' }
  if (method !== 'GET') {
    const key = supplied['Idempotency-Key']
    const time = supplied['X-Mutation-Started-At-Ms']
    if (binding.requiresAction?.({ method, path: route.path }) === false) {
      // 图票签发不带动作头，每次调用都是新签发；带了反而说明调用方弄错了路由。
      if (key !== undefined || time !== undefined) { return }
    }
    else {
      if (kind !== 'member' || typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key) || key.trim() !== key
        || typeof time !== 'string' || !/^(?:0|[1-9]\d*)$/.test(time) || String(Number(time)) !== time || !Number.isSafeInteger(Number(time))) {
        return
      }
      output['Idempotency-Key'] = key
      output['X-Mutation-Started-At-Ms'] = time
    }
  }
  let json: HubHttpRequest['body']
  if (method === 'POST') {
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
  if (Object.keys(supplied).some(key => !Object.hasOwn(output, key))) { return }
  const permitted = access(Object.freeze({ method, ...route, ...(json && { body: json }) }))
  if (permitted === 'public' || (permitted === 'member' && kind === 'member')) { return { url, method, ...requestPolicy, headers: output, ...(json && { body: json }) } }
}
