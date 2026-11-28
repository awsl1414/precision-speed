import { Buffer } from 'node:buffer'
import COS from 'cos-nodejs-sdk-v5'
import { MediaError } from '../../../modules/community-media/model.ts'

export interface CosCredentials {
  readonly secretId: string
  readonly secretKey: string
  readonly sessionToken?: string
  readonly expiresAtMs?: number
}

export interface CosOptions {
  readonly bucket: string
  readonly region: string
  readonly credentials: (deadlineMs?: number) => CosCredentials | Promise<CosCredentials>
  readonly now?: () => number
  readonly fetch?: typeof fetch
  readonly requestTimeoutMs?: number
}

export function unavailable(): never {
  throw new MediaError('UNAVAILABLE')
}

export async function cosOperation<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch {
    return unavailable()
  }
}

export function keyTime(nowMs: number, expiresAtMs: number): string {
  const start = Math.floor(nowMs / 1000)
  const end = Math.floor(expiresAtMs / 1000)
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs || end <= start) {
    return unavailable()
  }
  return `${start};${end}`
}

type Method = 'GET' | 'HEAD' | 'PUT' | 'DELETE'

export function createCosClient({
  bucket,
  region,
  credentials,
  now = Date.now,
  fetch: send = fetch,
  requestTimeoutMs = 10_000,
}: CosOptions, access: 'role' | 'http') {
  if (!/^[a-z\d][a-z\d-]{0,51}-\d{5,20}$/.test(bucket) || bucket.length > 63
    || !/^[a-z]{2}(?:-[a-z\d]+)+$/.test(region) || region.length > 63
    || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 60_000) {
    throw new TypeError('COS 媒体接入配置无效')
  }
  const host = `${bucket}.cos.${region}.myqcloud.com`
  const origin = `https://${host}`

  async function getCredentials(deadlineMs = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= now()) {
      return unavailable()
    }
    const auth = await credentials(deadlineMs)
    if (!auth || typeof auth.secretId !== 'string' || !/^[\w-]+$/.test(auth.secretId)
      || typeof auth.secretKey !== 'string' || !auth.secretKey.trim()
      || (access === 'role' && !auth.sessionToken)
      || (auth.sessionToken !== undefined && (typeof auth.sessionToken !== 'string' || !/^[\x21-\x7E]+$/.test(auth.sessionToken)))
      || deadlineMs <= now()
      || (auth.expiresAtMs !== undefined && (!Number.isSafeInteger(auth.expiresAtMs) || auth.expiresAtMs <= now()))) {
      return unavailable()
    }
    return auth
  }

  function objectUrl(key: string) {
    return new URL(`/${key}`, origin)
  }

  function sign(auth: CosCredentials, method: Method, key: string, time: string, headers = {}, query = {}) {
    return COS.getAuthorization({
      SecretId: auth.secretId,
      SecretKey: auth.secretKey,
      KeyTime: time,
      // SDK 的签名器支持 HEAD，发布包的 Method 类型未列出该方法。
      Method: method as Parameters<typeof COS.getAuthorization>[0]['Method'],
      Pathname: `/${key}`,
      Headers: { ...headers, host },
      Query: query,
    })
  }

  async function request(method: Method, key: string, input: {
    readonly headers?: Record<string, string>
    readonly query?: Record<string, string>
    readonly deadlineMs?: number
    readonly body?: RequestInit['body']
  } = {}) {
    const { headers = {}, query = {}, deadlineMs = Number.MAX_SAFE_INTEGER, body } = input
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= now()) {
      return unavailable()
    }
    const auth = await getCredentials(deadlineMs)
    const nowMs = now()
    const expiresAtMs = Math.min(nowMs + requestTimeoutMs, deadlineMs, auth.expiresAtMs ?? Number.MAX_SAFE_INTEGER)
    const url = objectUrl(key)
    url.search = new URLSearchParams(query).toString().replaceAll('+', '%20')
    const authorization = sign(auth, method, key, keyTime(nowMs, expiresAtMs), headers, query)
    return send(url, {
      method,
      body,
      headers: {
        ...headers,
        'accept-encoding': 'identity',
        authorization,
        ...(auth.sessionToken && { 'x-cos-security-token': auth.sessionToken }),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(expiresAtMs - nowMs),
    })
  }

  return { bucket, host, now, objectUrl, getCredentials, sign, request }
}

export function contentLength(headers: Headers): number {
  const value = headers.get('content-length')
  const bytes = Number(value)
  if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(bytes)) {
    return unavailable()
  }
  return bytes
}

export function isStrongETag(etag: unknown): etag is string {
  return typeof etag === 'string' && etag.length <= 512 && /^(?:"[^"\s\p{Cc}]+"|[\w-]+)$/u.test(etag)
}

export async function discard(response: Response) {
  await response.body?.cancel().catch(() => {})
}

export async function readBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) {
    return unavailable()
  }
  try {
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        return Buffer.concat(chunks, bytes)
      }
      bytes += value.byteLength
      if (bytes > maxBytes) {
        return unavailable()
      }
      chunks.push(value)
    }
  }
  finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function readXml(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) {
    return {}
  }
  const text = (await readBytes(response, 512 * 1024)).toString('utf8')
  if (!text.trim()) {
    return {}
  }
  if (/<!DOCTYPE/i.test(text)) {
    return unavailable()
  }
  return COS.util.xml2json(text)
}

export function field(node: unknown, key: string): unknown {
  return node && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined
}
