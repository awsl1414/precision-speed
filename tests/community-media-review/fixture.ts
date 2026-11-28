import type { ImageReviewCandidate, ImageReviewGateway, ImageReviewInboxEntry, ImageReviewPost, ImageReviewProcessor, ImageReviewStore, ImageReviewTrace, ImageReviewTransaction, ImageReviewWork, StageImageReview } from '../../server/modules/community-media-review/index.ts'
import type { MediaImage, MediaObject, MediaTransaction } from '../../server/modules/community-media/index.ts'
import { strict as assert } from 'node:assert'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { deliverMediaReview } from '../../server/adapters/cloudbase/media-http/inbox.ts'
import { cancelPostImageReview, createCommunityMediaReview, imageReviewWorkId, stagePostImageReview } from '../../server/modules/community-media-review/index.ts'
import { createCommunityMedia } from '../../server/modules/community-media/index.ts'

export const appId = 'wx1111111111111111'
export const ownerId = 'author'
export const postId = 'post-a'
export const openId = 'private-open-id'
export const leaseMs = 30_000
export const reviewWindowMs = 35 * 60_000
export const digest = (input: string) => createHash('sha256').update(input).digest('hex')

export function traceFor(contentHash: string) {
  return `trace-${contentHash}`
}

export function traceForImage(imageId: string) {
  return traceFor(digest(`community-media/sealed/${imageId}`))
}

export function fixture() {
  let time = 1_000_000
  let nonce = 0
  let data = {
    posts: new Map<string, ImageReviewPost & { publishedAtMs?: number }>(),
    images: new Map<string, MediaImage>(),
    objects: new Map<string, MediaObject>(),
    work: new Map<string, ImageReviewWork>(),
    traces: new Map<string, ImageReviewTrace>(),
    inbox: new Map<string, ImageReviewInboxEntry>(),
    attachments: new Set<string>(),
    topics: new Set<string>(),
    topicCount: 0,
  }
  const scanLimits: number[] = []
  const processed: Parameters<ImageReviewProcessor['process']>[0][] = []
  const requested: Parameters<ImageReviewGateway['request']>[0][] = []
  const hooks: {
    process?: ImageReviewProcessor['process']
    request?: ImageReviewGateway['request']
    publish?: () => void
    trace?: () => void
    candidates?: (candidates: readonly ImageReviewCandidate[]) => readonly ImageReviewCandidate[]
  } = {}
  const context = new AsyncLocalStorage<boolean>()
  const assertOutsideTransaction = () => assert.equal(context.getStore(), undefined)
  let tail = Promise.resolve()

  function transaction<T>(work: (tx: ImageReviewTransaction & MediaTransaction, draft: typeof data) => Promise<T>): Promise<T> {
    const next = tail.then(() => context.run(true, async () => {
      const draft = structuredClone(data)
      const tx: ImageReviewTransaction & MediaTransaction = {
        async getPost(id) { return draft.posts.get(id) ?? null },
        async getImage(id) { return draft.images.get(id) ?? null },
        async putImage(image) { draft.images.set(image.imageId, image) },
        async deleteImage(id) { draft.images.delete(id) },
        async getObject(key) { return draft.objects.get(key) ?? null },
        async putObject(object) { draft.objects.set(object.key, object) },
        async deleteObject(key) { draft.objects.delete(key) },
        async getDraftSlots() { return [] },
        async putDraftSlots() {},
        async getGrant() { return null },
        async putGrant() { throw new Error('fixture grants unavailable') },
        async deleteGrant() { throw new Error('fixture grants unavailable') },
        async getSession() { return null },
        async isMaintainer() { return false },
        async getReport() { return null },
        async hasEvidenceHold() { return false },
        async getWork(id) { return draft.work.get(id) ?? null },
        async insertWork(work) {
          assert.equal(draft.work.has(work.id), false)
          draft.work.set(work.id, work)
        },
        async putWork(work) {
          assert.ok(draft.work.has(work.id))
          draft.work.set(work.id, work)
        },
        async getTrace(id) { return draft.traces.get(id) ?? null },
        async putTrace(trace) {
          hooks.trace?.()
          draft.traces.set(trace.id, trace)
        },
        async getInbox(id) { return draft.inbox.get(id) ?? null },
        async updateInbox(id, update) {
          const entry = draft.inbox.get(id)
          assert.ok(entry)
          draft.inbox.set(id, { ...entry, ...update })
        },
        async failPost({ postId, revision, state, reviewFailure }) {
          const post = draft.posts.get(postId)
          assert.ok(post && post.revision === revision && ['pending', 'rejected', 'reviewUnavailable'].includes(post.state))
          draft.posts.set(postId, { ...post, state, reviewFailure })
        },
        async publishPost({ postId, revision, publishedAtMs }) {
          const post = draft.posts.get(postId)
          assert.ok(post && post.revision === revision && post.state === 'pending')
          draft.posts.set(postId, { ...post, state: 'published', publishedAtMs })
          draft.attachments.add(postId)
          draft.topics.add(`topic-a/${postId}`)
          draft.topicCount++
          hooks.publish?.()
        },
      }
      const result = await work(tx, draft)
      data = draft
      return result
    }))
    tail = next.then(() => {}, () => {})
    return next
  }

  const store: ImageReviewStore = {
    transaction,
    async scanDue({ nowMs, limit }) {
      scanLimits.push(limit)
      const candidates: (ImageReviewCandidate & { nextRunAtMs: number })[] = []
      for (const work of data.work.values()) {
        if ('nextRunAtMs' in work && work.nextRunAtMs <= nowMs) {
          candidates.push({ kind: 'work', id: work.id, nextRunAtMs: work.nextRunAtMs })
        }
      }
      for (const entry of data.inbox.values()) {
        if ((entry.state === 'pending' || entry.state === 'conflict') && entry.nextRunAtMs <= nowMs) {
          candidates.push({ kind: 'inbox', id: entry.id, nextRunAtMs: entry.nextRunAtMs })
        }
      }
      candidates.sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id))
      return (hooks.candidates?.(candidates) ?? candidates).slice(0, limit)
    },
  }

  const unavailable = async () => {
    throw new Error('fixture storage unavailable')
  }
  const media = createCommunityMedia({
    store: { transaction, scanCleanup: async () => [] },
    storage: { signPost: unavailable, head: unavailable, copyIfMatch: unavailable, deleteObject: unavailable },
    bucket: 'private-test',
    downloadBaseUrl: 'https://test.invalid/',
    objectLeaseMs: leaseMs - 1,
    uploadSafetyMs: 1,
    now: () => time,
    randomId: () => `derived-${++nonce}`,
  })
  const processor: ImageReviewProcessor = {
    ...media,
    async process(input) {
      assertOutsideTransaction()
      assert.ok(input.writeUntilMs > time)
      for (const key of Object.values(input.keys)) {
        assert.equal(data.objects.get(key)?.kind, 'derived')
      }
      processed.push(input)
      if (hooks.process) {
        return hooks.process(input)
      }
      const metadata = { mime: 'image/png', sizeBytes: 20, contentDigest: digest(input.sealed.key) } as const
      return { outcome: 'sanitized', variants: { full: metadata, thumb: metadata } }
    },
  }
  const gateway: ImageReviewGateway = {
    async request(input) {
      assertOutsideTransaction()
      assert.ok(input.stopAtMs > time)
      assert.equal(input.openId, openId)
      assert.ok(input.full.key.endsWith('/full'))
      requested.push(input)
      return hooks.request ? hooks.request(input) : { outcome: 'accepted', traceId: traceFor(input.full.contentDigest) }
    },
  }
  const makeWorker = () => createCommunityMediaReview({ appId, store, gateway, processor, now: () => time, leaseMs })
  const worker = makeWorker()

  function submit(imageIds: readonly string[], overrides: Partial<Omit<StageImageReview, 'imageIds'>> = {}, fail = false) {
    return transaction(async (tx, draft) => {
      const input: StageImageReview = {
        postId,
        imageIds,
        ownerId,
        openId,
        expectedRevision: 0,
        mode: 'submit',
        submittedAtMs: time,
        submissionDigest: digest('same submission'),
        ...overrides,
      }
      const { expectedRevision, submissionDigest } = input
      for (const imageId of imageIds) {
        const existing = draft.images.get(imageId)
        if (!existing) {
          const key = `community-media/sealed/${imageId}`
          draft.images.set(imageId, {
            imageId,
            ownerId,
            draftId: 'draft',
            localImageId: imageId,
            state: 'ready',
            cleanupAtMs: time + 90_000,
            uploadUntilMs: time,
            stagingKey: `community-media/staging/${imageId}`,
            sizeBytes: 100,
            mime: 'image/png',
            sealed: { key, etag: 'etag', sizeBytes: 100 },
          })
          draft.objects.set(key, { kind: 'sealed', outcome: 'claimed', key, imageId, sourceETag: 'etag', writeUntilMs: time, cleanupAtMs: null })
        }
      }
      await media.bindPostImages(tx, { postId, ownerId, imageIds, draftId: 'draft', expectedRevision })
      await stagePostImageReview(tx, input)
      draft.posts.set(postId, { postId, ownerId, state: 'pending', revision: expectedRevision + 1, imageIds, reviewSubmissionDigest: submissionDigest })
      if (fail) {
        throw new Error('fixture submission rollback')
      }
    })
  }

  function remove(state: 'deleted' | 'takenDown', cancel = true) {
    return transaction(async (tx, draft) => {
      const post = draft.posts.get(postId)
      assert.ok(post)
      if (cancel) {
        await cancelPostImageReview(tx, post, time)
      }
      await media.removePostImages(tx, post)
      draft.posts.set(postId, { ...post, state, revision: post.revision + 1 })
    })
  }

  function callback(traceId: string, suggest: ImageReviewInboxEntry['result']['suggest'] = 'pass', overrides: Partial<ImageReviewInboxEntry['result']> = {}) {
    return deliverMediaReview({
      transaction: work => transaction(async (_tx, draft) => work({
        async get(key) { return draft.inbox.get(key) ?? null },
        async insert(entry) { draft.inbox.set(entry.id, entry) },
        async markConflict(key, conflict) {
          const entry = draft.inbox.get(key)
          assert.ok(entry)
          draft.inbox.set(key, { ...entry, state: 'conflict', conflict })
        },
      })),
    }, { appId, traceId, result: { version: 2, errorCode: 0, suggest, ...overrides } }, time)
  }

  return {
    store,
    assertOutsideTransaction,
    hooks,
    processed,
    requested,
    scanLimits,
    transaction,
    submit,
    remove,
    callback,
    makeWorker,
    run: (extraMs = leaseMs) => worker.runBatch({ stopAtMs: time + extraMs }),
    now: () => time,
    advance(byMs: number) { time += byMs },
    inspect: () => structuredClone(data),
    post: () => structuredClone(data.posts.get(postId)),
    work: (imageId: string, revision = 1) => structuredClone(data.work.get(imageReviewWorkId({ postId, imageId, revision }))),
  }
}

export function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}
