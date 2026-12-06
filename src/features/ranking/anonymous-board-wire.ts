export const BOARD_WINDOW_MS = 168 * 60 * 60 * 1000
export const BOARD_MAX_BYTES = 64 * 1024

export interface PublicBoardItem {
  readonly publicationId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
  readonly publishedAtMs: number
  readonly expiresAtMs: number
  readonly source: 'userShare'
}

export interface PublicBoardPage {
  readonly items: readonly PublicBoardItem[]
  readonly nextCursor: string | null
  readonly asOfMs: number
}

export interface BoardResponse {
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  readonly bodyText: string
  readonly source: { readonly request: object, readonly finalUrl: string }
}

export type BoardFailure
  = | { readonly kind: 'clock' | 'network' | 'timeout' | 'protocol' }
    | { readonly kind: 'server', readonly status: number }
    | { readonly kind: 'rate-limited', readonly retryAtMs: number }

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOKEN = /^[\w.-]{1,128}$/
const ENVELOPE_KEYS = new Set(['items', 'nextCursor', 'asOfMs'])
const ITEM_KEYS = new Set(['publicationId', 'methodId', 'completedAtMs', 'downloadBps', 'uploadBps', 'latencyMs', 'publishedAtMs', 'expiresAtMs', 'source'])
const ERROR_KEYS = new Set(['code', 'message', 'details'])
const PRIVATE_KEY = /mine|owner|user|open.?id|union.?id|subject|account|device|model|network|ssid|^ip|ipaddress|rawip|localip|publicip|round|result|revision|consent|retention|retained|comparison|token|credential|identity|session|authorization|cookie|guest|wechat|^summary$|^publication$|^state$|^savedatms$|^attachment$|^recordid$|^private|^personal|^isown|^constructor$|^prototype$/

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function exact(pattern: RegExp, value: unknown): value is string {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value
}

export function epoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
}

export function metric(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

export function compatible(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => {
    if (keys.has(key)) {
      return true
    }
    const field = value[key]
    return exact(/^[A-Z][\w-]{0,63}$/i, key)
      && !PRIVATE_KEY.test(key.toLowerCase().replace(/[_-]/g, ''))
      && (field === null || typeof field === 'boolean' || (typeof field === 'number' && Number.isFinite(field))
        || (typeof field === 'string' && field.length <= 256))
  })
}

function withinUtf8Budget(text: string): boolean {
  if (text.length > BOARD_MAX_BYTES) {
    return false
  }
  let bytes = 0
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      const low = text.charCodeAt(++index)
      if (!(low >= 0xDC00 && low <= 0xDFFF)) {
        return false
      }
      bytes += 4
    }
    else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      return false
    }
    else {
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3
    }
    if (bytes > BOARD_MAX_BYTES) {
      return false
    }
  }
  return true
}

function readBody(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !withinUtf8Budget(raw)) {
    return
  }
  try {
    const value: unknown = JSON.parse(raw)
    const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}]/g
    const objects: Set<string>[] = []
    // 先判语法，再查解码后的键；JSON.parse 会静默覆盖重复键。
    for (let token = tokens.exec(raw); token; token = tokens.exec(raw)) {
      if (token[0] === '{') {
        objects.push(new Set())
      }
      else if (token[0] === '}') {
        objects.pop()
      }
      else if (token[0][0] === '"') {
        let index = tokens.lastIndex
        while (' \r\n\t'.includes(raw.charAt(index)) && index < raw.length) {
          index++
        }
        if (raw[index] === ':') {
          const key: string = JSON.parse(token[0])
          const keys = objects[objects.length - 1]
          if (keys.has(key)) {
            return
          }
          keys.add(key)
        }
      }
    }
    return record(value) ? value : undefined
  }
  catch {
    return undefined
  }
}

function readItem(value: unknown, asOfMs: number): PublicBoardItem | undefined {
  if (!record(value) || !compatible(value, ITEM_KEYS)) {
    return
  }
  const { publicationId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs, publishedAtMs, expiresAtMs, source } = value
  if (!exact(UUID_V4, publicationId) || !exact(TOKEN, methodId)
    || !metric(downloadBps, 1) || !metric(uploadBps, 1) || !metric(latencyMs, 0)
    || !epoch(completedAtMs) || !epoch(publishedAtMs) || !epoch(expiresAtMs)
    || publishedAtMs > asOfMs || expiresAtMs <= asOfMs || expiresAtMs !== completedAtMs + BOARD_WINDOW_MS || source !== 'userShare') {
    return
  }
  return Object.freeze({ publicationId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs, publishedAtMs, expiresAtMs, source })
}

/**
 * 榜单顺序由 Hub 决定，客户端只校验、不重排：下行速率降序为主键，依次接完成时间、公开时间、
 * `publicationId` 降序。上行速率只展示，不参与排序。负数表示 a 排在 b 之前；返回正数意味着
 * 本页或跨页边界与 Hub 约定相反，调用方一律判 `protocol`。
 */
export function boardOrder(a: PublicBoardItem, b: PublicBoardItem): number {
  return b.downloadBps - a.downloadBps || b.completedAtMs - a.completedAtMs || b.publishedAtMs - a.publishedAtMs
    || (a.publicationId === b.publicationId ? 0 : a.publicationId < b.publicationId ? 1 : -1)
}

const ERROR_CODES: Readonly<Partial<Record<number, string>>> = {
  400: 'bad_request',
  404: 'not_found',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'invalid_input',
  429: 'too_many_requests',
  503: 'service_unavailable',
}

function readHeaders(pairs: BoardResponse['headers']): Map<string, string> | undefined {
  if (!Array.isArray(pairs) || pairs.length > 64) {
    return
  }
  const headers = new Map<string, string>()
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      return
    }
    const [name, value] = pair
    if (!exact(/^[\w!#$%&'*+.^`|~-]{1,128}$/, name) || typeof value !== 'string'
      || value.length > 2048 || /[\r\n\0]/.test(value)) {
      return
    }
    const key = name.toLowerCase()
    if (key === 'set-cookie' || key === 'set-cookie2' || key === 'location') {
      return
    }
    if (key === 'cache-control' || key === 'content-type' || key === 'x-request-id' || key === 'retry-after') {
      if (headers.has(key)) {
        return
      }
      headers.set(key, value.trim())
    }
  }
  const cacheControl = headers.get('cache-control') ?? ''
  if (exact(/^[\w.-]{1,128}$/, headers.get('x-request-id'))
    && !cacheControl.includes('"') && cacheControl.toLowerCase().split(',').some(directive => directive.trim() === 'no-store')
    && exact(/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i, headers.get('content-type'))) {
    return headers
  }
}

export function readAnonymousResponse(response: BoardResponse, request: { readonly url: string }, now: number): { readonly body: Record<string, unknown> } | BoardFailure {
  const protocol = { kind: 'protocol' } as const
  if (response?.source?.request !== request || response.source.finalUrl !== request.url
    || !Number.isInteger(response.status) || (response.status !== 200 && typeof ERROR_CODES[response.status] !== 'string')) {
    return protocol
  }
  const headers = readHeaders(response.headers)
  if (!headers) {
    return protocol
  }
  const body = readBody(response.bodyText)
  if (!body) {
    return protocol
  }
  if (response.status !== 200) {
    if (!compatible(body, ERROR_KEYS) || body.code !== ERROR_CODES[response.status]
      || typeof body.message !== 'string' || !body.message.trim() || body.details !== null) {
      return protocol
    }
    if (response.status === 429) {
      const seconds = headers.get('retry-after')
      const retryAtMs = now + Number(seconds) * 1000
      return exact(/^\d{1,13}$/, seconds) && epoch(retryAtMs) && retryAtMs > now
        ? { kind: 'rate-limited', retryAtMs }
        : protocol
    }
    return { kind: 'server', status: response.status }
  }
  return { body }
}

export function readBoardResponse(response: BoardResponse, request: { readonly url: string }, limit: number, earliest: number, now: number, skew: number): PublicBoardPage | BoardFailure {
  const protocol = { kind: 'protocol' } as const
  const parsed = readAnonymousResponse(response, request, now)
  if ('kind' in parsed) {
    return parsed
  }
  const { body } = parsed
  const { items, nextCursor, asOfMs } = body
  // 三条与 `now` 相关的判据各管一件事，缺一不可，skew 的松紧同时作用于前两条：
  // `asOfMs < earliest` 挡重放与回退——earliest 是最近一次已验水位，首屏退化为请求发出时刻
  // 减 clock skew（`anonymous-board.ts` 的 start）；`asOfMs > now + skew` 挡服务端时间离谱
  // 超前，即设备时钟明显滞后；条目级 `expiresAtMs <= asOfMs` 挡已过期行。默认容差只在
  // `readSkew`（`platform/wechat/hub-trusted.ts`）里定义，不要在这里另设默认，否则两处判据
  // 会对同一份回执给出不同结论。
  if (!compatible(body, ENVELOPE_KEYS) || !epoch(asOfMs) || asOfMs < earliest || asOfMs > now + skew
    || !Array.isArray(items) || items.length > limit
    || !(nextCursor === null || exact(/^[\x21-\x7E]{1,1024}$/, nextCursor))) {
    return protocol
  }
  const accepted: PublicBoardItem[] = []
  for (const row of items) {
    const item = readItem(row, asOfMs)
    if (!item || (accepted.length && boardOrder(accepted[accepted.length - 1], item) > 0)) {
      return protocol
    }
    accepted.push(item)
  }
  return { items: accepted, nextCursor, asOfMs }
}
