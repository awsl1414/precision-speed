import type { SpeedTestStopReason } from '../../features/speed-test/index.ts'
import type { WechatResponseHeaders } from '../wechat/request.ts'

const CACHE_HEADERS = ['cache-status', 'x-cache', 'x-cache-status', 'cf-cache-status', 'x-proxy-cache']
const HEX_DIGITS = '0123456789abcdef'
const RESPONSE_HEADERS = new Set([
  'location',
  'refresh',
  'content-range',
  'content-encoding',
  'transfer-encoding',
  'age',
  'content-type',
  'content-length',
  ...CACHE_HEADERS,
])

export interface HttpResponsePolicy {
  readonly status: number | readonly number[]
  readonly mediaType: 'application/octet-stream' | 'text/plain' | 'application/json'
  readonly maxResponseBytes: number
  readonly exactBytes?: number
  readonly allowUnknownLength?: true
}

export class HttpRequestFailure extends Error {
  readonly kind: SpeedTestStopReason

  constructor(kind: SpeedTestStopReason) {
    super(kind)
    this.kind = kind
  }
}

export function failRequest(kind: SpeedTestStopReason): never {
  throw new HttpRequestFailure(kind)
}

export function acceptsStatus(policy: HttpResponsePolicy, status: number): boolean {
  return typeof policy.status === 'number' ? policy.status === status : policy.status.includes(status)
}

export function verifyResponseHeaders(
  { statusCode, header }: WechatResponseHeaders,
  policy: HttpResponsePolicy,
): number | undefined {
  // 开发者工具的响应头事件可能不带状态码，完成回调仍需验证状态和头。
  if (statusCode !== undefined && !acceptsStatus(policy, statusCode)) {
    failRequest('http')
  }

  const headers = new Map<string, string>()
  for (const name of Object.keys(header)) {
    const key = name.toLowerCase()
    if (!RESPONSE_HEADERS.has(key)) {
      continue
    }
    const value = header[name]
    if (headers.has(key) || typeof value !== 'string') {
      failRequest('protocol')
    }
    headers.set(key, value.trim())
  }

  if (headers.has('location') || headers.has('refresh') || headers.has('content-range')) {
    failRequest('http')
  }
  const encoding = headers.get('content-encoding')?.toLowerCase()
  const transferEncoding = headers.get('transfer-encoding')?.toLowerCase()
  if ((encoding !== undefined && encoding !== 'identity')
    || (transferEncoding !== undefined && (!policy.allowUnknownLength || transferEncoding !== 'chunked' || headers.has('content-length')))) {
    failRequest('protocol')
  }
  const age = headers.get('age')
  if (age !== undefined && !/^0+$/.test(age)) {
    failRequest('protocol')
  }
  for (const name of CACHE_HEADERS) {
    if (/(?:^|[^a-z\d])(?:hit|stale|revalidated|updating|expired)(?:[^a-z\d]|$)/i.test(headers.get(name) ?? '')) {
      failRequest('protocol')
    }
  }

  const mediaType = headers.get('content-type')?.toLowerCase()
  const [type, ...parameters] = mediaType?.split(';') ?? []
  if (type?.trim() !== policy.mediaType || (parameters.length > 0 && (
    policy.mediaType === 'application/octet-stream'
    || parameters.length !== 1
    || !/^charset\s*=\s*(?:utf-8|"utf-8"|us-ascii|"us-ascii")$/.test(parameters[0].trim())
  ))) {
    failRequest('protocol')
  }

  const length = headers.get('content-length')
  if (length === undefined && policy.allowUnknownLength && policy.exactBytes === undefined) {
    return undefined
  }
  const bytes = Number(length)
  if (!length || !/^[1-9]\d*$/.test(length) || !Number.isSafeInteger(bytes)
    || bytes > policy.maxResponseBytes || (policy.exactBytes !== undefined && bytes !== policy.exactBytes)) {
    failRequest('protocol')
  }
  return bytes
}

export function readAscii(data: ArrayBuffer): string {
  let text = ''
  for (const byte of new Uint8Array(data)) {
    if (byte > 0x7F) {
      failRequest('protocol')
    }
    text += String.fromCharCode(byte)
  }
  return text
}

export function readJson(data: ArrayBuffer): unknown {
  let encoded = ''
  for (const byte of new Uint8Array(data)) {
    encoded += `%${HEX_DIGITS[byte >> 4]}${HEX_DIGITS[byte & 0x0F]}`
  }
  try {
    return JSON.parse(decodeURIComponent(encoded))
  }
  catch {
    failRequest('protocol')
  }
}
