import type { MediaObjectKind } from '../../../modules/community-media/model.ts'
import type { MediaStorage } from '../../../modules/community-media/ports.ts'
import type { CosOptions } from './client.ts'
import { Buffer } from 'node:buffer'
import { isMediaObjectKey } from '../../../modules/community-media/model.ts'
import { cosOperation, createCosClient, discard, field, readXml, unavailable } from './client.ts'
import { mediaPrefixes, requireKey } from './keys.ts'

export interface CosMaintenanceStorage extends Pick<MediaStorage, 'deleteObject'> {
  readonly listObjects: (input: {
    readonly kind: MediaObjectKind
    readonly limit: number
    readonly marker?: string
    readonly deadlineMs?: number
  }) => Promise<{ readonly keys: readonly string[], readonly nextMarker: string | null }>
}

function isListedKey(key: unknown, prefix: string): key is string {
  return typeof key === 'string' && key.startsWith(prefix) && Buffer.byteLength(key) <= 1024
}

function decodeListedKey(value: unknown, prefix: string) {
  const key = typeof value === 'string' && decodeURIComponent(value)
  return isListedKey(key, prefix) ? key : unavailable()
}

export function createCosMaintenanceStorage(options: CosOptions): CosMaintenanceStorage {
  const client = createCosClient(options, 'role')
  return {
    deleteObject: ({ key, leaseUntilMs }) => cosOperation(async () => {
      requireKey(key, 'staging', 'sealed', 'derived')
      const response = await client.request('DELETE', key, { deadlineMs: leaseUntilMs })
      try {
        const deleted = response.status === 204 && !response.headers.has('x-cos-version-id') && !response.headers.has('x-cos-delete-marker')
        const missing = response.status === 404 && field((await readXml(response)).Error, 'Code') === 'NoSuchKey'
        if (client.now() >= leaseUntilMs || (!deleted && !missing)) {
          return unavailable()
        }
      }
      finally {
        await discard(response)
      }
    }),
    listObjects: ({ kind, limit, marker, deadlineMs = Number.MAX_SAFE_INTEGER }) => cosOperation(async () => {
      if (!Object.hasOwn(mediaPrefixes, kind) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        return unavailable()
      }
      const prefix = mediaPrefixes[kind]
      if (marker !== undefined && !isListedKey(marker, prefix)) {
        return unavailable()
      }
      const response = await client.request('GET', '', {
        deadlineMs,
        query: {
          'prefix': prefix,
          'max-keys': limit.toString(),
          'encoding-type': 'url',
          ...(marker !== undefined && { marker }),
        },
      })
      if (response.status !== 200) {
        await discard(response)
        return unavailable()
      }
      const { ListBucketResult: page } = await readXml(response)
      const truncated = field(page, 'IsTruncated')
      const contents = field(page, 'Contents')
      const entries = Array.isArray(contents) ? contents : contents === undefined ? [] : [contents]
      if (client.now() >= deadlineMs || field(page, 'Name') !== client.bucket || field(page, 'EncodingType') !== 'url'
        || (truncated !== 'true' && truncated !== 'false') || entries.length > limit) {
        return unavailable()
      }
      const keys = entries.map(entry => decodeListedKey(field(entry, 'Key'), prefix))
      const lastKey = keys.at(-1)
      const nextMarker = truncated === 'true' ? decodeListedKey(field(page, 'NextMarker'), prefix) : null
      if (nextMarker !== null && (nextMarker !== lastKey
        || (marker !== undefined && Buffer.compare(Buffer.from(nextMarker), Buffer.from(marker)) <= 0))) {
        return unavailable()
      }
      return { keys: keys.filter(isMediaObjectKey), nextMarker }
    }),
  }
}
