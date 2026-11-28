import type { Buffer } from 'node:buffer'
import type { ImageReadAuthorization } from '../../../modules/community-media/index.ts'
import type { CosOptions } from './client.ts'
import { mediaLimits } from '../../../modules/community-media/model.ts'
import { contentLength, cosOperation, createCosClient, discard, keyTime, readBytes, unavailable } from './client.ts'
import { requireKey } from './keys.ts'

const reviewUrlMs = 40 * 60_000

export interface CosImageReader {
  readonly readSanitizedImage: (authorization: Extract<ImageReadAuthorization, { status: 200 }>) => Promise<Buffer>
}

export interface CosReviewReader {
  readonly signReviewGet: (key: string, deadlineMs?: number) => Promise<string>
}

export function createCosImageReader(options: CosOptions): CosImageReader {
  const client = createCosClient(options, 'http')
  return {
    readSanitizedImage: authorization => cosOperation(async () => {
      const { status, objectKey, mime, sizeBytes } = authorization
      requireKey(objectKey, 'derived')
      if (status !== 200 || (mime !== 'image/jpeg' && mime !== 'image/png')
        || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > mediaLimits.maxFullBytes) {
        return unavailable()
      }
      const response = await client.request('GET', objectKey)
      try {
        if (response.status !== 200 || response.headers.get('content-type') !== mime
          || (response.headers.get('content-encoding') ?? 'identity') !== 'identity'
          || contentLength(response.headers) !== sizeBytes) {
          return unavailable()
        }
      }
      catch {
        await discard(response)
        return unavailable()
      }
      const body = await readBytes(response, sizeBytes)
      return body.length === sizeBytes ? body : unavailable()
    }),
  }
}

export function createCosReviewReader(options: CosOptions): CosReviewReader {
  const client = createCosClient(options, 'role')
  return {
    signReviewGet: (key, deadlineMs) => cosOperation(async () => {
      requireKey(key, 'derived')
      if (!key.endsWith('/full')) {
        return unavailable()
      }
      const auth = await client.getCredentials(deadlineMs)
      const nowMs = client.now()
      const expiresAtMs = nowMs + reviewUrlMs
      if (!auth.sessionToken || auth.expiresAtMs === undefined || auth.expiresAtMs < expiresAtMs) {
        return unavailable()
      }
      const url = client.objectUrl(key)
      url.search = new URLSearchParams(client.sign(auth, 'GET', key, keyTime(nowMs, expiresAtMs))).toString()
      url.searchParams.set('x-cos-security-token', auth.sessionToken)
      return url.href
    }),
  }
}
