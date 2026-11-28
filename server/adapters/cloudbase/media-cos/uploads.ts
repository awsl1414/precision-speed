import type { MediaStorage } from '../../../modules/community-media/ports.ts'
import type { CosOptions } from './client.ts'
import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { mediaLimits } from '../../../modules/community-media/model.ts'
import { contentLength, cosOperation, createCosClient, discard, field, isStrongETag, keyTime, readXml, unavailable } from './client.ts'
import { requireKey } from './keys.ts'

const sealHeader = 'x-cos-meta-seal-source'

export type CosUploadStorage = Pick<MediaStorage, 'signPost' | 'head' | 'copyIfMatch'>

export function createCosUploadStorage(options: CosOptions): CosUploadStorage {
  const client = createCosClient(options, 'role')

  async function head(key: string, deadlineMs?: number) {
    const response = await client.request('HEAD', key, { deadlineMs })
    const code = response.headers.get('x-cos-error-code')
    if (response.status === 404 && (code === null || code === 'NoSuchKey')) {
      return null
    }
    const etag = response.headers.get('etag')
    if (response.status !== 200 || response.headers.has('x-cos-version-id') || !isStrongETag(etag)) {
      return unavailable()
    }
    return { metadata: { etag, sizeBytes: contentLength(response.headers) }, seal: response.headers.get(sealHeader) }
  }

  async function copyAttempt(key: string, headers: Record<string, string>, deadlineMs: number) {
    try {
      const response = await client.request('PUT', key, { headers, deadlineMs })
      const { status } = response
      if (status === 429 || status >= 500) {
        await discard(response)
        return 'retry'
      }
      const body = await readXml(response)
      const code = field(body.Error, 'Code')
      if (status === 200 && !response.headers.has('x-cos-version-id')
        && code === undefined && isStrongETag(field(body.CopyObjectResult, 'ETag'))) {
        return 'copied'
      }
      if ((status === 412 && (code === undefined || code === 'PreconditionFailed'))
        || ([200, 404].includes(status) && code === 'NoSuchKey')
        || (status === 200 && code === 'PreconditionFailed')) {
        return 'source-changed'
      }
      if ([200, 409].includes(status) && code === 'FileAlreadyExists') {
        return 'occupied'
      }
      return 'failed'
    }
    catch {
      return 'retry'
    }
  }

  return {
    signPost: input => cosOperation(async () => {
      const { bucket, expiresAtMs, contentLengthRange, fixedFields } = input
      const { key, 'Content-Type': mime, success_action_status: status } = fixedFields
      requireKey(key, 'staging')
      if (bucket !== client.bucket || contentLengthRange.length !== 2
        || contentLengthRange[0] !== 1 || contentLengthRange[1] !== mediaLimits.maxUploadBytes
        || (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') || status !== '204') {
        return unavailable()
      }
      const auth = await client.getCredentials()
      const nowMs = client.now()
      if (!auth.sessionToken || expiresAtMs > nowMs + mediaLimits.policyMs || (auth.expiresAtMs ?? Infinity) < expiresAtMs) {
        return unavailable()
      }
      const time = keyTime(nowMs, expiresAtMs)
      const fixed = { key, 'Content-Type': mime, 'success_action_status': status, 'acl': 'default' }
      const algorithm = 'sha1'
      const policy = JSON.stringify({
        expiration: new Date(expiresAtMs).toISOString(),
        conditions: [
          { bucket },
          ...Object.entries(fixed).map(([name, value]) => ({ [name]: value })),
          ['content-length-range', 1, mediaLimits.maxUploadBytes],
          { 'q-sign-algorithm': algorithm },
          { 'q-ak': auth.secretId },
          { 'q-sign-time': time },
        ],
      })
      const signKey = createHmac(algorithm, auth.secretKey).update(time).digest('hex')
      const policyHash = createHash(algorithm).update(policy).digest('hex')
      return {
        uploadUrl: client.objectUrl('').href,
        formFields: {
          ...fixed,
          'policy': Buffer.from(policy).toString('base64'),
          'q-sign-algorithm': algorithm,
          'q-ak': auth.secretId,
          'q-key-time': time,
          'q-signature': createHmac(algorithm, signKey).update(policyHash).digest('hex'),
          'x-cos-security-token': auth.sessionToken,
        },
      }
    }),
    head: key => cosOperation(async () => {
      requireKey(key, 'staging', 'sealed')
      return (await head(key))?.metadata ?? null
    }),
    copyIfMatch: ({ sourceKey, destinationKey, sourceETag, writeUntilMs }) => cosOperation(async () => {
      requireKey(sourceKey, 'staging')
      requireKey(destinationKey, 'sealed')
      if (!isStrongETag(sourceETag)) {
        return unavailable()
      }
      const seal = createHash('sha256').update(JSON.stringify([sourceKey, sourceETag])).digest('hex')
      const headers = {
        'content-length': '0',
        'x-cos-copy-source': `${client.host}/${sourceKey}`,
        'x-cos-copy-source-if-match': sourceETag,
        'x-cos-forbid-overwrite': 'true',
        'x-cos-metadata-directive': 'Replaced',
        [sealHeader]: seal,
      }
      let outcome = await copyAttempt(destinationKey, headers, writeUntilMs)
      if (outcome === 'retry') {
        outcome = await copyAttempt(destinationKey, headers, writeUntilMs)
      }
      if (outcome === 'copied') {
        return outcome
      }
      if (outcome === 'failed') {
        return unavailable()
      }
      const destination = await head(destinationKey, writeUntilMs)
      if (destination?.seal === seal) {
        return 'copied'
      }
      if (destination === null && outcome === 'source-changed') {
        return outcome
      }
      return unavailable()
    }),
  }
}
