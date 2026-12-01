import type { HubHttpRequest, HubHttpResponse, HubTask } from './transport.ts'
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
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype)
    return
  const fields: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (!field?.enumerable || !('value' in field) || key === '__proto__' || key === 'toJSON')
      return
    fields[key] = field.value
  }
  return Object.freeze(fields)
}

function requestPath(tail: string): { path: string, query: string } | undefined {
  const split = tail.indexOf('?')
  const path = split < 0 ? tail : tail.slice(0, split)
  const query = split < 0 ? '' : tail.slice(split + 1)
  if (!path.slice(1).split('/').every(segment => canonicalComponent(segment, true)))
    return
  if (split >= 0) {
    const keys = new Set<string>()
    for (const pair of query.split('&')) {
      const [key, value, extra] = pair.split('=')
      if (!/^[a-z][a-zA-Z0-9]*$/.test(key) || key.trim() !== key || keys.has(key)
        || value === undefined || extra !== undefined || !canonicalComponent(value, false))
        return
      keys.add(key)
    }
  }
  return { path, query }
}

export function scopedRequest(
  base: string,
  prefix: string,
  access: HubCommunityBinding['access'],
  kind: 'guest' | 'member',
  input: HubHttpRequest,
): HubHttpRequest | undefined {
  const { url, method, headers, body, cache, redirect, retries, credentials } = input
  const root = `${base}${prefix}`
  if (typeof url !== 'string' || !url.startsWith(`${root}/`)
    || (method !== 'GET' && method !== 'POST' && method !== 'DELETE')
    || cache !== requestPolicy.cache || redirect !== requestPolicy.redirect
    || retries !== requestPolicy.retries || credentials !== requestPolicy.credentials)
    return
  const route = requestPath(url.slice(root.length))
  if (!route)
    return

  const supplied = snapshotRecord(headers)
  if (supplied?.['Cache-Control'] !== 'no-store')
    return
  const output: Record<string, string> = { 'Cache-Control': 'no-store' }
  if (method !== 'GET') {
    const key = supplied['Idempotency-Key']
    const time = supplied['X-Mutation-Started-At-Ms']
    if (kind !== 'member' || typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key) || key.trim() !== key
      || typeof time !== 'string' || !/^(?:0|[1-9]\d*)$/.test(time) || String(Number(time)) !== time || !Number.isSafeInteger(Number(time)))
      return
    output['Idempotency-Key'] = key
    output['X-Mutation-Started-At-Ms'] = time
  }
  let json: HubHttpRequest['body']
  if (method === 'POST') {
    const data = snapshotRecord(body)
    if (supplied['Content-Type'] !== 'application/json' || !data
      || !Object.values(data).every(value => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))))
      return
    json = data as HubHttpRequest['body']
    output['Content-Type'] = 'application/json'
  }
  else if (body !== undefined) {
    return
  }
  if (Object.keys(supplied).some(key => !Object.prototype.hasOwnProperty.call(output, key)))
    return
  const permitted = access(Object.freeze({ method, ...route, ...(json && { body: json }) }))
  if (permitted === 'public' || (permitted === 'member' && kind === 'member'))
    return { url, method, ...requestPolicy, headers: output, ...(json && { body: json }) }
}
