import type { ImageGrant, MediaCleanupCandidate, MediaImage, MediaObject, MediaPost, MediaReport, MediaStorage, MediaStore, MediaTransaction, MediaViewerSession, UploadPolicyInput } from '../../server/modules/community-media/index.ts'
import { strict as assert } from 'node:assert'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createCommunityMedia } from '../../server/modules/community-media/index.ts'

interface TestTransaction extends MediaTransaction {
  putPost: (post: MediaPost) => void
  putSession: (id: string, session: MediaViewerSession) => void
  putReport: (id: string, report: MediaReport) => void
  setMaintainer: (id: string, enabled: boolean) => void
  setEvidenceHold: (binding: { postId: string, imageId: string }, untilMs: number | null) => void
}

const bindingKey = ({ postId, imageId }: { postId: string, imageId: string }) => JSON.stringify([postId, imageId])

export function createMemoryMediaStore() {
  let data = {
    drafts: new Map<string, readonly { localImageId: string, imageId: string }[]>(),
    images: new Map<string, MediaImage>(),
    objects: new Map<string, MediaObject>(),
    grants: new Map<string, ImageGrant>(),
    posts: new Map<string, MediaPost>(),
    sessions: new Map<string, MediaViewerSession>(),
    maintainers: new Set<string>(),
    reports: new Map<string, MediaReport>(),
    evidence: new Map<string, number | null>(),
  }
  let tail = Promise.resolve()
  const context = new AsyncLocalStorage<boolean>()
  let nextFailure: Error | undefined

  function transaction<T>(work: (tx: TestTransaction) => Promise<T>): Promise<T> {
    const result = tail.then(() => context.run(true, async () => {
      if (nextFailure) {
        const failure = nextFailure
        nextFailure = undefined
        throw failure
      }
      const draft = structuredClone(data)
      const result = await work({
        async getImage(id) { return draft.images.get(id) ?? null },
        async putImage(image) { draft.images.set(image.imageId, image) },
        async deleteImage(id) { draft.images.delete(id) },
        async getDraftSlots(owner, id) { return draft.drafts.get(JSON.stringify([owner, id])) ?? [] },
        async putDraftSlots(owner, id, slots) {
          const key = JSON.stringify([owner, id])
          if (slots.length) {
            draft.drafts.set(key, slots)
          }
          else {
            draft.drafts.delete(key)
          }
        },
        async getObject(key) { return draft.objects.get(key) ?? null },
        async putObject(object) { draft.objects.set(object.key, object) },
        async deleteObject(key) { draft.objects.delete(key) },
        async getGrant(digest) { return draft.grants.get(digest) ?? null },
        async putGrant(grant) { draft.grants.set(grant.digest, grant) },
        async deleteGrant(digest) { draft.grants.delete(digest) },
        async getPost(id) { return draft.posts.get(id) ?? null },
        async getSession(id) { return draft.sessions.get(id) ?? null },
        async isMaintainer(id) { return draft.maintainers.has(id) },
        async getReport(id) { return draft.reports.get(id) ?? null },
        async hasEvidenceHold(binding, nowMs) {
          const untilMs = draft.evidence.get(bindingKey(binding))
          return untilMs === null || (untilMs !== undefined && untilMs > nowMs)
        },
        putPost(post) { draft.posts.set(post.postId, post) },
        putSession(id, session) { draft.sessions.set(id, session) },
        putReport(id, report) { draft.reports.set(id, report) },
        setMaintainer(id, enabled) {
          if (enabled) {
            draft.maintainers.add(id)
          }
          else {
            draft.maintainers.delete(id)
          }
        },
        setEvidenceHold(binding, untilMs) { draft.evidence.set(bindingKey(binding), untilMs) },
      })
      data = structuredClone(draft)
      return result
    }))
    tail = result.then(() => {}, () => {})
    return result
  }

  const store: MediaStore = {
    transaction,
    async scanCleanup({ nowMs, limit }) {
      const due: (MediaCleanupCandidate & { due: number })[] = []
      for (const [id, image] of data.images) {
        if (image.cleanupAtMs !== null && image.cleanupAtMs <= nowMs) {
          due.push({ kind: 'image', id, due: image.cleanupAtMs })
        }
      }
      for (const [id, object] of data.objects) {
        if (object.cleanupAtMs !== null && object.cleanupAtMs <= nowMs) {
          due.push({ kind: 'object', id, due: object.cleanupAtMs })
        }
      }
      for (const [id, grant] of data.grants) {
        if (grant.expiresAtMs <= nowMs) {
          due.push({ kind: 'grant', id, due: grant.expiresAtMs })
        }
      }
      return due.sort((first, second) => first.due - second.due || first.id.localeCompare(second.id)).slice(0, limit)
    },
  }
  return {
    store,
    transaction,
    inspect: () => structuredClone(data),
    assertOutsideTransaction: () => assert.equal(context.getStore(), undefined),
    failNextTransaction(error: Error) { nextFailure = error },
  }
}

export const ownerId = 'author'
export const draftId = 'draft-a'
export const postId = 'post-a'
export const objectLeaseMs = 30_000
export const uploadSafetyMs = 1_000

interface MediaFixtureStorageHooks {
  beforeSign?: (input: UploadPolicyInput) => Promise<void>
  beforeCopy?: (input: Parameters<MediaStorage['copyIfMatch']>[0]) => Promise<void>
  afterCopy?: (input: Parameters<MediaStorage['copyIfMatch']>[0]) => Promise<void>
  beforeDelete?: (input: Parameters<MediaStorage['deleteObject']>[0]) => Promise<void>
}

export function reservation(localImageId = 'local-a') {
  return { localImageId, sizeBytes: 200, mime: 'image/png' }
}

export function fixture() {
  const memory = createMemoryMediaStore()
  let time = 1_000_000
  let nonce = 0

  const blobs = new Map<string, { etag: string, sizeBytes: number, bytes?: string }>()
  const policies: UploadPolicyInput[] = []
  const copies: Parameters<MediaStorage['copyIfMatch']>[0][] = []
  const deletions: string[] = []
  const hooks: MediaFixtureStorageHooks = {}
  const storage: MediaStorage = {
    async signPost(input) {
      memory.assertOutsideTransaction()
      policies.push(input)
      await hooks.beforeSign?.(input)
      return { uploadUrl: 'https://private-upload.example.test/', formFields: { policy: 'signed-policy' } }
    },
    async head(key) {
      memory.assertOutsideTransaction()
      return blobs.get(key) ?? null
    },
    async copyIfMatch(input) {
      memory.assertOutsideTransaction()
      copies.push(input)
      assert.equal(memory.inspect().objects.get(input.destinationKey)?.kind, 'sealed')
      await hooks.beforeCopy?.(input)
      const object = blobs.get(input.sourceKey)
      if (object?.etag !== input.sourceETag) {
        return 'source-changed'
      }
      blobs.set(input.destinationKey, { ...object })
      await hooks.afterCopy?.(input)
      return 'copied'
    },
    async deleteObject(input) {
      memory.assertOutsideTransaction()
      deletions.push(input.key)
      assert.ok(memory.inspect().objects.get(input.key)?.cleanupLease)
      await hooks.beforeDelete?.(input)
      blobs.delete(input.key)
    },
  }
  const media = createCommunityMedia({
    store: memory.store,
    storage,
    now: () => time,
    randomId: () => `media-id-${++nonce}`,
    bucket: 'private-media-test',
    downloadBaseUrl: 'https://media.example.test/v1/community/image/',
    objectLeaseMs,
    uploadSafetyMs,
  })

  async function reserve(localImageId = 'local-a') {
    const { slots: [slot] } = await media.reserveImages(ownerId, { draftId, images: [reservation(localImageId)] })
    assert.ok(slot)
    return slot
  }

  async function stage(localImageId = 'local-a') {
    const slot = await reserve(localImageId)
    assert.equal(slot.uploaded, false)
    blobs.set(slot.formFields.key, { etag: '"head-a"', sizeBytes: 200, bytes: 'original bytes' })
    return slot
  }

  async function ready(localImageId = 'local-a') {
    const { imageId } = await stage(localImageId)
    return media.completeImage(ownerId, { draftId, imageId })
  }

  function publish(imageIds: readonly string[], expectedRevision = 0, state: MediaPost['state'] = 'pending') {
    return memory.transaction(async (tx) => {
      await media.bindPostImages(tx, { ownerId, draftId, postId, expectedRevision, imageIds })
      tx.putPost({ ownerId, postId, state, revision: expectedRevision + 1, imageIds })
    })
  }

  return {
    media,
    memory,
    hooks,
    blobs,
    policies,
    copies,
    deletions,
    reserve,
    stage,
    ready,
    publish,
    now: () => time,
    advance(byMs: number) { time += byMs },
  }
}

export function latch() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

export function testMetadata() {
  return {
    full: { mime: 'image/png', sizeBytes: 256, contentDigest: 'a'.repeat(64) },
    thumb: { mime: 'image/jpeg', sizeBytes: 32, contentDigest: 'b'.repeat(64) },
  } as const
}
