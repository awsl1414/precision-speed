import type { MediaObjectKind } from '../../../modules/community-media/model.ts'
import type { CloudbaseMediaScope, MediaDocument } from '../business/media-records.ts'
import type { MediaInspectionCursors } from './runner.ts'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { nodeResult } from '../business/media-database.ts'
import { record } from '../business/media-records.ts'
import { field, unavailable } from '../media-cos/client.ts'
import { mediaPrefixes } from '../media-cos/keys.ts'

export interface MediaInspectionConfig {
  readonly bucket: string
  readonly kinds: readonly MediaObjectKind[]
}

export interface CloudbaseInspectionDatabase {
  collection: (name: 'media_inspection_cursors') => {
    add: (data: MediaDocument) => Promise<{ id: string }>
    where: (filter: MediaDocument) => {
      limit: (limit: number) => { get: () => Promise<{ data: unknown }> }
      options: (options: { multiple: false }) => { update: (data: MediaDocument) => Promise<{ updated: number }> }
    }
  }
}

const versionPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

function checkpoint(prefix: string, version: unknown, marker: unknown) {
  if (typeof version !== 'string' || !versionPattern.test(version)
    || (marker !== null && (typeof marker !== 'string' || !marker.startsWith(prefix) || Buffer.byteLength(marker) > 1024))) {
    return unavailable()
  }
  return { version, marker }
}

export function createCloudbaseInspectionCursors(
  { appId, environmentId }: CloudbaseMediaScope,
  { bucket, kinds }: MediaInspectionConfig,
  getDatabase: () => CloudbaseInspectionDatabase,
) {
  const allowed = new Set(kinds)
  function identity(kind: MediaObjectKind) {
    if (!allowed.has(kind) || !Object.hasOwn(mediaPrefixes, kind)) {
      return unavailable()
    }
    const prefix = mediaPrefixes[kind]
    const _id = createHash('sha256').update(JSON.stringify(['precision.media.inspection.v1', appId, environmentId, bucket, prefix])).digest('hex')
    return { _id, appId, environmentId, bucket, prefix }
  }
  const collection = () => getDatabase().collection('media_inspection_cursors')

  return {
    async read(kind: MediaObjectKind) {
      const expected = identity(kind)
      const { data } = nodeResult(await collection().where({ _id: expected._id }).limit(1).get())
      if (!Array.isArray(data) || data.length > 1) {
        return unavailable()
      }
      if (data.length === 0) {
        return null
      }
      const row = record(data[0])
      if (!Object.entries(expected).every(([key, value]) => row[key] === value)) {
        return unavailable()
      }
      return checkpoint(expected.prefix, row.version, row.marker)
    },
    async advance({ kind, version, marker }: Parameters<MediaInspectionCursors['advance']>[0]) {
      const expected = identity(kind)
      const next = checkpoint(expected.prefix, randomUUID(), marker)
      const cursors = collection()
      if (version === null) {
        try {
          const { id } = nodeResult(await cursors.add({ ...expected, ...next }))
          return id === expected._id ? true : unavailable()
        }
        catch (error) {
          if (field(error, 'code') === 'DATABASE_DUPLICATE_WRITE') {
            return false
          }
          throw error
        }
      }
      if (!versionPattern.test(version)) {
        return unavailable()
      }
      const { updated } = nodeResult(await cursors.where({ ...expected, version }).options({ multiple: false }).update(next))
      if (updated !== 0 && updated !== 1) {
        return unavailable()
      }
      return updated === 1
    },
  }
}
