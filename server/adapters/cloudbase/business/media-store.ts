import type { MediaCleanupCandidate, MediaImage, MediaStore, MediaTransaction } from '../../../modules/community-media/index.ts'
import type { MediaCloudbaseCollections, MediaCloudbaseQueries, MediaCloudbaseRunner, MediaCollection, MediaProofCollection } from './media-database.ts'
import type { CloudbaseMediaScope, MediaDocument } from './media-records.ts'
import { isDeepStrictEqual } from 'node:util'
import { isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { moderationCaseId, moderationRetentionMs } from '../../../modules/moderation/index.ts'
import { digest, expiringImageStates, fields, id, integer, invalidMediaRecord, objectKey, objectState, oneOf, readGrant, readImage, readObject, readPost, readSession, readSlot, record, storageKey, text } from './media-records.ts'

async function readPoint(document: { get: () => Promise<{ data: unknown }> }, key: string): Promise<MediaDocument | null> {
  const { data } = await document.get()
  if (data === null) {
    return null
  }
  const row = record(data)
  return row._id === key ? row : invalidMediaRecord()
}

function mediaDocuments(transaction: MediaCloudbaseCollections) {
  const observed = new Map<string, MediaDocument | null>()

  async function read(name: MediaCollection, key: string) {
    const address = `${name}/${key}`
    const previous = observed.get(address)
    if (previous !== undefined) {
      return previous
    }
    const value = await readPoint(transaction.collection(name).doc(key), key)
    observed.set(address, value)
    return value
  }

  async function put(name: MediaCollection, key: string, data: MediaDocument) {
    const current = await read(name, key)
    const next = { ...data, _id: key }
    if (isDeepStrictEqual(current, next)) {
      return
    }
    const collection = transaction.collection(name)
    if (current === null) {
      const { _id } = await collection.add({ data: next })
      if (_id !== key) {
        invalidMediaRecord()
      }
    }
    else {
      const document = collection.doc(key)
      const { _id, stats } = await document.set({ data })
      if (_id !== key || (stats.updated !== 1 && (stats.updated !== 0 || !isDeepStrictEqual(await readPoint(document, key), next)))) {
        invalidMediaRecord()
      }
    }
    observed.set(`${name}/${key}`, next)
  }

  async function remove(name: MediaCollection, key: string) {
    if (await read(name, key)) {
      const { stats } = await transaction.collection(name).doc(key).remove()
      if (stats.removed !== 1) {
        invalidMediaRecord()
      }
      observed.set(`${name}/${key}`, null)
    }
  }

  return { read, put, remove }
}

export function cloudbaseMediaTransaction(transaction: MediaCloudbaseCollections, scope: CloudbaseMediaScope): MediaTransaction {
  const { environmentId } = scope
  const { read, put, remove } = mediaDocuments(transaction)
  const objectId = (key: string) => storageKey('object', environmentId, objectKey(key))
  const slotId = (ownerId: string, draftId: string, localImageId: string) => storageKey('slot', ownerId, draftId, localImageId)
  const readProof = (name: MediaProofCollection, key: string) => readPoint(transaction.collection(name).doc(key), key)

  async function getImage(imageId: string) {
    const row = await read('media_assets', id(imageId))
    return row && readImage(imageId, row)
  }

  async function getPost(postId: string) {
    const row = await readProof('posts', id(postId))
    return row && readPost(postId, row)
  }

  async function getCaseRevision(targetId: string, nowMs: number): Promise<number | null> {
    const row = await readProof('report_cases', moderationCaseId({ targetType: 'post', targetId }))
    if (!row) {
      return null
    }
    if (row.targetType !== 'post' || row.targetId !== targetId) {
      invalidMediaRecord()
    }
    const revision = integer(row.targetRevision, 1)
    const state = oneOf(row.state, 'pending', 'processed')
    if (state === 'pending') {
      return revision
    }
    oneOf(row.outcome, 'takenDown', 'targetRemoved')
    const processedAtMs = integer(row.processedAtMs)
    const purgeAtMs = integer(row.purgeAtMs, processedAtMs)
    return nowMs < Math.min(purgeAtMs, processedAtMs + moderationRetentionMs) ? revision : null
  }

  async function readDraft(ownerId: string, draftId: string) {
    const key = storageKey('draft', id(ownerId), id(draftId))
    const row = await read('media_uploads', key)
    if (!row) {
      return { key, localImageIds: [] }
    }
    if (row.kind !== 'draft' || row.ownerId !== ownerId || row.draftId !== draftId || !isMediaImageIdList(row.localImageIds, 1)) {
      invalidMediaRecord()
    }
    return { key, localImageIds: row.localImageIds }
  }

  function putSlot(image: Extract<MediaImage, { state: 'reserved' | 'ready' }>) {
    const { ownerId, draftId, localImageId, imageId, state, stagingKey, uploadUntilMs, cleanupAtMs } = image
    return put('media_uploads', slotId(ownerId, draftId, localImageId), {
      kind: 'slot',
      ownerId,
      draftId,
      localImageId,
      imageId,
      state,
      stagingKey,
      uploadUntilMs,
      cleanupAtMs,
    })
  }

  return {
    getImage,
    async putImage(image) {
      const { imageId, ...data } = readImage(image.imageId, { ...image })
      await put('media_assets', imageId, fields(data))
      if (image.state === 'ready') {
        const { ownerId, draftId, localImageId } = image
        const row = await read('media_uploads', slotId(ownerId, draftId, localImageId))
        if (row && readSlot(row, ownerId, draftId, localImageId).imageId === imageId) {
          await putSlot(image)
        }
      }
    },
    deleteImage: imageId => remove('media_assets', id(imageId)),
    async getDraftSlots(ownerId, draftId) {
      const { localImageIds } = await readDraft(ownerId, draftId)
      return Promise.all(localImageIds.map(async (localImageId) => {
        const row = await read('media_uploads', slotId(ownerId, draftId, localImageId))
        return row ? readSlot(row, ownerId, draftId, localImageId) : invalidMediaRecord()
      }))
    },
    async putDraftSlots(ownerId, draftId, slots) {
      const { key, localImageIds: previous } = await readDraft(ownerId, draftId)
      const localImageIds = slots.map(slot => slot.localImageId)
      if (!isMediaImageIdList(localImageIds) || !isMediaImageIdList(slots.map(slot => slot.imageId))) {
        invalidMediaRecord()
      }
      for (const slot of slots) {
        const image = await getImage(slot.imageId)
        if (!image || (image.state !== 'reserved' && image.state !== 'ready')
          || image.ownerId !== ownerId || image.draftId !== draftId || image.localImageId !== slot.localImageId) {
          invalidMediaRecord()
        }
        await putSlot(image)
      }
      for (const localImageId of previous) {
        if (!localImageIds.includes(localImageId)) {
          await remove('media_uploads', slotId(ownerId, draftId, localImageId))
        }
      }
      // CloudBase 事务只支持主键读。草稿键让不同 localImageId 的并发写入也竞争同一份九图容量。
      if (localImageIds.length) {
        await put('media_uploads', key, { kind: 'draft', ownerId, draftId, localImageIds })
      }
      else {
        await remove('media_uploads', key)
      }
    },
    async getObject(key) {
      const row = await read('media_objects', objectId(key))
      if (!row) {
        return null
      }
      return row.environmentId === environmentId ? readObject(key, row) : invalidMediaRecord()
    },
    putObject(object) {
      const state = objectState(object)
      const data = fields(readObject(object.key, { ...object, state }))
      return put('media_objects', objectId(object.key), { ...data, environmentId, state })
    },
    deleteObject: key => remove('media_objects', objectId(key)),
    async getGrant(hash) {
      const row = await read('image_grants', digest(hash))
      return row && readGrant(hash, row)
    },
    putGrant(grant) {
      const { digest: hash, ...data } = readGrant(grant.digest, { ...grant })
      return put('image_grants', hash, data)
    },
    deleteGrant: hash => remove('image_grants', digest(hash)),
    getPost,
    async getSession(sessionId) {
      const row = await readProof('sessions', digest(sessionId))
      return row && readSession(row, scope)
    },
    async isMaintainer(userId) {
      const row = await readProof('maintainers', id(userId))
      if (row && typeof row.enabled !== 'boolean') {
        invalidMediaRecord()
      }
      return row?.enabled === true
    },
    async getReport(reportId, nowMs) {
      const row = await readProof('reports', id(reportId))
      if (!row) {
        return null
      }
      const targetType = oneOf(row.targetType, 'post', 'reply')
      if (targetType !== 'post') {
        return null
      }
      const targetId = id(row.targetId)
      const revision = await getCaseRevision(targetId, nowMs)
      if (revision === null) {
        return null
      }
      const post = await getPost(targetId)
      if (!post || (post.revision !== revision
        && (!(post.state === 'deleted' || post.state === 'takenDown') || post.revision !== revision + 1))) {
        return null
      }
      return { targetType, targetId }
    },
    async hasEvidenceHold({ postId, revision, imageId }, nowMs) {
      const caseRevision = await getCaseRevision(postId, nowMs)
      if (caseRevision === null) {
        return false
      }
      if (caseRevision === revision) {
        return true
      }
      const post = await getPost(postId)
      return (post?.state === 'deleted' || post?.state === 'takenDown') && post.revision === revision
        && revision === caseRevision + 1 && post.imageIds.includes(imageId)
    },
  }
}

type CleanupRow = MediaCleanupCandidate & { due: number, storageId: string }

function byDue(left: CleanupRow, right: CleanupRow): number {
  return left.due - right.due || Number(left.storageId > right.storageId) - Number(left.storageId < right.storageId)
}

async function scanCleanup(database: MediaCloudbaseQueries, { environmentId }: CloudbaseMediaScope, nowMs: number, limit: number) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new RangeError('媒体清理时间或批量上限无效')
  }
  const { command } = database
  const range = command.and([command.gte(0), command.lte(nowMs)])

  async function scan(
    name: MediaCollection,
    kind: MediaCleanupCandidate['kind'],
    dueField: 'cleanupAtMs' | 'expiresAtMs',
    filters: MediaDocument = {},
  ): Promise<CleanupRow[]> {
    const projection = { _id: true, [dueField]: true, ...(kind === 'object' ? { key: true } : {}) }
    const { data } = await database.collection(name).where({ ...filters, [dueField]: range }).orderBy(dueField, 'asc').orderBy('_id', 'asc').field(projection).limit(limit).get()
    if (!Array.isArray(data) || data.length > limit) {
      invalidMediaRecord()
    }
    let previous: CleanupRow | undefined
    return data.map((entry) => {
      const row = record(entry)
      const storageId = kind === 'image' ? id(row._id) : digest(row._id)
      const key = kind === 'object' ? objectKey(row.key) : storageId
      if (kind === 'object' && storageKey('object', environmentId, key) !== storageId) {
        invalidMediaRecord()
      }
      const item: CleanupRow = { kind, id: key, due: integer(row[dueField], 0, nowMs), storageId }
      if (previous && byDue(previous, item) >= 0) {
        invalidMediaRecord()
      }
      previous = item
      return item
    })
  }

  const batches = await Promise.all([
    ...expiringImageStates.map(state => scan('media_assets', 'image', 'cleanupAtMs', { state })),
    scan('media_objects', 'object', 'cleanupAtMs', { environmentId, state: 'scheduled' }),
    scan('image_grants', 'grant', 'expiresAtMs'),
  ])
  return batches.flat().sort(byDue).slice(0, limit).map(({ kind, id }) => ({ kind, id }))
}

export function createCloudbaseMediaStore({ scope, getDatabase, runTransaction }: {
  scope: CloudbaseMediaScope
  getDatabase: () => MediaCloudbaseQueries
  runTransaction: MediaCloudbaseRunner
}): MediaStore {
  text(scope.appId)
  text(scope.environmentId)
  return {
    transaction: work => runTransaction(transaction => work(cloudbaseMediaTransaction(transaction, scope))),
    scanCleanup: ({ nowMs, limit }) => scanCleanup(getDatabase(), scope, nowMs, limit),
  }
}
