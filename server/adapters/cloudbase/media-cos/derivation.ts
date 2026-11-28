import type { createCommunityMedia } from '../../../modules/community-media/index.ts'
import type { CosOptions } from './client.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mediaLimits, mediaObjectKey } from '../../../modules/community-media/model.ts'
import { contentLength, cosOperation, createCosClient, discard, field, isStrongETag, readBytes, readXml, unavailable } from './client.ts'
import { requireKey } from './keys.ts'

type CommunityMedia = ReturnType<typeof createCommunityMedia>
type Lease = NonNullable<Awaited<ReturnType<CommunityMedia['beginDerivation']>>>
type Result = Parameters<CommunityMedia['commitDerivation']>[2]
interface Variant {
  readonly bytes: Buffer
  readonly metadata: Result['full']
}
type Variants = Readonly<Record<keyof Result, Variant>>
type PutOutcome = { etag: string } | 'occupied' | 'unknown'

const digestHeader = 'x-cos-meta-content-sha256'

export interface CosDerivationStorage {
  readonly readSealedImage: (lease: Lease) => Promise<Buffer>
  readonly writeSanitizedImages: (lease: Lease, variants: Variants) => Promise<Result>
}

function validateVariant({ bytes, metadata }: Variant) {
  const { mime, sizeBytes, contentDigest } = metadata
  if (!Buffer.isBuffer(bytes) || bytes.length !== sizeBytes || sizeBytes < 1 || sizeBytes > mediaLimits.maxFullBytes
    || (mime !== 'image/jpeg' && mime !== 'image/png')) {
    return unavailable()
  }
  const body = Buffer.from(bytes)
  if (createHash('sha256').update(body).digest('hex') !== contentDigest) {
    return unavailable()
  }
  const headers = {
    'content-length': String(sizeBytes),
    'content-type': mime,
    'content-md5': createHash('md5').update(body).digest('base64'),
    'x-cos-acl': 'private',
    'x-cos-forbid-overwrite': 'true',
    [digestHeader]: contentDigest,
  }
  return { body, headers, metadata: { mime, sizeBytes, contentDigest } }
}

function isUnencodedObject(response: Response): boolean {
  return !response.redirected && !response.headers.has('x-cos-version-id') && !response.headers.has('x-cos-delete-marker')
    && !response.headers.has('transfer-encoding') && (response.headers.get('content-encoding') ?? 'identity') === 'identity'
}

export function createCosDerivationStorage(options: CosOptions): CosDerivationStorage {
  const client = createCosClient(options, 'role')

  function requireLiveLease(deadlineMs: number) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= client.now()) {
      return unavailable()
    }
  }

  function validateLease({ attemptId, writeUntilMs, sealed, keys }: Lease) {
    requireLiveLease(writeUntilMs)
    const { key, etag, sizeBytes } = sealed
    const { full, thumb } = keys
    requireKey(key, 'sealed')
    requireKey(full, 'derived')
    requireKey(thumb, 'derived')
    if (typeof attemptId !== 'string' || !isStrongETag(etag)
      || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > mediaLimits.maxUploadBytes) {
      return unavailable()
    }
    const prefix = mediaObjectKey('derived', attemptId)
    if (full !== `${prefix}/full` || thumb !== `${prefix}/thumb`) {
      return unavailable()
    }
    return { key, etag, sizeBytes, full, thumb, deadlineMs: writeUntilMs }
  }

  async function putOnce(key: string, { body, headers }: ReturnType<typeof validateVariant>, deadlineMs: number): Promise<PutOutcome> {
    let response: Response
    try {
      response = await client.request('PUT', key, { body, headers, deadlineMs })
    }
    catch {
      return 'unknown'
    }
    try {
      const { status } = response
      const etag = response.headers.get('etag')
      if (response.redirected || response.headers.has('x-cos-version-id') || response.headers.has('x-cos-delete-marker')) {
        return unavailable()
      }
      if (status === 200 && isStrongETag(etag)) {
        return { etag }
      }
      if (status === 409 && field((await readXml(response)).Error, 'Code') === 'FileAlreadyExists') {
        return 'occupied'
      }
      if (status === 408 || status === 429 || status >= 500) {
        return 'unknown'
      }
      return unavailable()
    }
    finally {
      await discard(response)
    }
  }

  async function checkStored(key: string, metadata: Result['full'], deadlineMs: number, etag?: string): Promise<boolean> {
    const response = await client.request('HEAD', key, { deadlineMs, headers: etag ? { 'if-match': etag } : {} })
    try {
      requireLiveLease(deadlineMs)
      if (!isUnencodedObject(response) || response.headers.has('content-range')) {
        return unavailable()
      }
      const storedEtag = response.headers.get('etag')
      const error = response.headers.get('x-cos-error-code')
      if (response.status === 404 && (error === null || error === 'NoSuchKey')) {
        return false
      }
      if (response.status !== 200 || !isStrongETag(storedEtag) || (etag !== undefined && storedEtag !== etag)
        || response.headers.get('content-type') !== metadata.mime || contentLength(response.headers) !== metadata.sizeBytes
        || response.headers.get(digestHeader) !== metadata.contentDigest) {
        return unavailable()
      }
      return true
    }
    finally {
      await discard(response)
    }
  }

  async function writeVariant(key: string, variant: ReturnType<typeof validateVariant>, deadlineMs: number) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await putOnce(key, variant, deadlineMs)
      const etag = typeof outcome === 'object' ? outcome.etag : undefined
      if (await checkStored(key, variant.metadata, deadlineMs, etag)) {
        return variant.metadata
      }
      if (outcome !== 'unknown') {
        break
      }
    }
    return unavailable()
  }

  return {
    readSealedImage: lease => cosOperation(async () => {
      const { key, etag, sizeBytes, deadlineMs } = validateLease(lease)
      const last = sizeBytes - 1
      const response = await client.request('GET', key, {
        deadlineMs,
        headers: { 'if-match': etag, 'range': `bytes=0-${last}` },
      })
      try {
        requireLiveLease(deadlineMs)
        const range = response.headers.get('content-range')
        // COS 仅在返回部分内容时保证 206。无论状态如何，都必须证实返回的是整个已认领对象。
        const complete = response.status === 206 ? range === `bytes 0-${last}/${sizeBytes}` : response.status === 200 && range === null
        if (!complete || !isUnencodedObject(response) || response.headers.get('etag') !== etag
          || contentLength(response.headers) !== sizeBytes) {
          return unavailable()
        }
        const bytes = await readBytes(response, sizeBytes)
        requireLiveLease(deadlineMs)
        return bytes.length === sizeBytes ? bytes : unavailable()
      }
      finally {
        await discard(response)
      }
    }),
    writeSanitizedImages: (lease, variants) => cosOperation(async () => {
      const { full, thumb, deadlineMs } = validateLease(lease)
      const fullVariant = validateVariant(variants.full)
      const thumbVariant = validateVariant(variants.thumb)
      // 两个并发调用若产出不同结果，先确认大图可防止落下来自另一份结果的缩略图。
      const fullMetadata = await writeVariant(full, fullVariant, deadlineMs)
      const thumbMetadata = await writeVariant(thumb, thumbVariant, deadlineMs)
      requireLiveLease(deadlineMs)
      return { full: fullMetadata, thumb: thumbMetadata }
    }),
  }
}
