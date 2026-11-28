import type { MediaStore } from '../../server/modules/community-media/index.ts'
import type { PostRecord } from '../../server/modules/community/contracts.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 审核事务契约须在云函数目标版本的 Node.js 上直接复验。
import test from 'node:test'
import { cloudbaseCommunityTransaction } from '../../server/adapters/cloudbase/business/community-store.ts'
import { objectState, storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { cloudbaseMediaTransaction } from '../../server/adapters/cloudbase/business/media-store.ts'
import { createCloudbaseMediaReviewInbox } from '../../server/adapters/cloudbase/media-http/cloudbase-inbox.ts'
import { deliverMediaReview } from '../../server/adapters/cloudbase/media-http/inbox.ts'
import { nodeImageReviewCollections } from '../../server/adapters/cloudbase/media-maintenance/image-review-database.ts'
import { createCloudbaseImageReviewStore, withCloudbaseImageReviewSubmissionTransaction } from '../../server/adapters/cloudbase/media-maintenance/index.ts'
import { scoreAttachment } from '../../server/modules/community-author/index.ts'
import { cancelPostImageReview, createCommunityMediaReview, imageReviewTraceKey, imageReviewWorkId, imageReviewWorkKind, stagePostImageReview } from '../../server/modules/community-media-review/index.ts'
import { createCommunityMedia } from '../../server/modules/community-media/index.ts'
import { topicIdFor, topicLinkIdFor } from '../../server/modules/community-topics/index.ts'
import { databaseFixture } from './database.ts'

const scope = { appId: 'wx-fixture', environmentId: 'fixture-review-env' }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const fixtureTime = 100
const ownerId = 'owner'
const postId = 'post'
const topicNames = ['fiber link', 'Wi-Fi', 'Local Network', '测速分享', '家用网络']
const normalize = (name: string) => name.toLowerCase()
const makeTraceId = (imageId: string) => `trace-${imageId}`
const makeTraceKey = (imageId: string) => imageReviewTraceKey(scope.appId, makeTraceId(imageId))
const attachment = {
  source: 'userShared',
  nodeLabel: '测速节点',
  networkType: 'wifi',
  downloadBps: 1000,
  uploadBps: 100,
  latencyMs: 5,
  internal: 'snapshot',
}

async function unexpected(): Promise<never> {
  throw new Error('测试无需对象存储')
}

function setup() {
  const db = databaseFixture()
  const store = createCloudbaseImageReviewStore({ scope, getDatabase: () => db.database })
  const mediaStore: MediaStore = {
    scanCleanup: unexpected,
    transaction: work => db.database.runTransaction(raw => work(cloudbaseMediaTransaction(nodeImageReviewCollections(raw), scope)), 0),
  }
  let now = fixtureTime
  let keyCounter = 0
  const media = createCommunityMedia({
    store: mediaStore,
    bucket: 'test-bucket',
    downloadBaseUrl: 'https://example.test/image',
    uploadSafetyMs: 60_000,
    objectLeaseMs: 10,
    now: () => now,
    randomId: () => `random-${++keyCounter}`,
    storage: { signPost: unexpected, head: unexpected, copyIfMatch: unexpected, deleteObject: unexpected },
  })
  const requests: string[] = []
  const workerOptions = {
    appId: scope.appId,
    store,
    now: () => now,
    leaseMs: 30,
    processor: { ...media, process: unexpected },
    gateway: {
      async request({ full }: { full: { key: string } }) {
        const imageId = full.key.split('/').at(-2)!
        assert.equal(db.row('work_items', imageReviewWorkId({ postId, revision: 1, imageId }))?.openId, undefined)
        requests.push(imageId)
        return { outcome: 'accepted' as const, traceId: makeTraceId(imageId) }
      },
    },
  }
  const review = createCommunityMediaReview(workerOptions)
  const inbox = createCloudbaseMediaReviewInbox({
    command: { set: value => value },
    runTransaction: (work, attempts) => db.database.runTransaction(async (raw) => {
      const collection = raw.collection('moderation_inbox')
      await work({
        collection: () => ({
          doc: key => ({
            get: () => collection.doc(key).get(),
            create: data => collection.add({ ...data, _id: key }),
            update: data => collection.doc(key).update(data),
          }),
        }),
      })
    }, attempts),
  })

  function derive(imageId: string, revision = 1) {
    const variants = Object.fromEntries(['full', 'thumb'].map((variant) => {
      const key = `community-media/derived/${imageId}/${variant}`
      const object = { kind: 'derived' as const, key, cleanupAtMs: null }
      db.seed('media_objects', storageKey('object', scope.environmentId, key), { ...object, environmentId: scope.environmentId, state: objectState(object) })
      return [variant, { key, mime: 'image/jpeg', sizeBytes: 25, contentDigest: hash(`${imageId}/${variant}`) }]
    }))
    db.seed('media_assets', imageId, {
      ...db.row('media_assets', imageId),
      ownerId,
      binding: { postId, revision },
      state: 'bound',
      sealed: null,
      cleanupAtMs: null,
      variants,
    })
  }

  async function submit(imageIds: string[], { failure = false, photosReady = true, names = topicNames }: {
    failure?: boolean
    photosReady?: boolean
    names?: string[]
  } = {}) {
    db.seed('media_uploads', storageKey('draft', ownerId, 'draft'), {
      kind: 'draft',
      ownerId,
      draftId: 'draft',
      localImageIds: imageIds.map(imageId => `local-${imageId}`),
    })
    for (const imageId of imageIds) {
      db.seed('media_assets', imageId, {
        ownerId,
        draftId: 'draft',
        localImageId: `local-${imageId}`,
        state: 'ready',
        cleanupAtMs: 100_000,
        stagingKey: `community-media/staging/${imageId}`,
        uploadUntilMs: 90_000,
        mime: 'image/jpeg',
        sizeBytes: 100,
        sealed: { key: `community-media/sealed/${imageId}`, etag: 'etag', sizeBytes: 100 },
      })
      db.seed('media_uploads', storageKey('slot', ownerId, 'draft', `local-${imageId}`), {
        kind: 'slot',
        ownerId,
        draftId: 'draft',
        localImageId: `local-${imageId}`,
        imageId,
        state: 'ready',
        stagingKey: `community-media/staging/${imageId}`,
        uploadUntilMs: 90_000,
        cleanupAtMs: 100_000,
      })
    }
    const topics = names.map(name => ({ topicId: topicIdFor(normalize(name)), name }))
    const post: PostRecord = {
      postId,
      ownerId,
      nickname: 'tester',
      category: 'networkExperience',
      title: 'title',
      body: 'body',
      state: 'pending',
      revision: 1,
      submittedAtMs: now,
      replyCount: 0,
      reviewSubmissionDigest: hash('submission'),
      imageIds,
      attachment,
      topics,
      reviewTopicApproval: {
        post: { postId, revision: 1, ownerId },
        topics: topics.map(topic => ({ ...topic, normalizedName: normalize(topic.name), reviewedNewName: true })),
      },
    }
    await db.database.runTransaction(async (raw) => {
      const collections = nodeImageReviewCollections(raw)
      const mediaTx = cloudbaseMediaTransaction(collections, scope)
      const community = cloudbaseCommunityTransaction({
        collection: name => collections.collection(name as 'posts'),
      })
      await withCloudbaseImageReviewSubmissionTransaction(collections, { scope, media: mediaTx, community }, async (tx) => {
        await media.bindPostImages(mediaTx, { ownerId, draftId: 'draft', postId, expectedRevision: 0, imageIds })
        assert.equal(await tx.getPost(postId), null)
        await stagePostImageReview(tx, {
          mode: 'submit',
          ownerId,
          openId: 'wx-open-id',
          postId,
          expectedRevision: 0,
          submittedAtMs: now,
          imageIds,
          submissionDigest: post.reviewSubmissionDigest!,
        })
        assert.equal((await tx.getWork(imageReviewWorkId({ postId, revision: 1, imageId: imageIds[0] })))?.state, 'pending')
        await community.putPost(post)
        assert.equal((await tx.getPost(postId))?.reviewSubmissionDigest, hash('submission'))
        if (failure) {
          throw new Error('fixture submit')
        }
      })
    }, 0)
    if (photosReady) {
      for (const imageId of imageIds) {
        derive(imageId)
      }
    }
  }
  return {
    db,
    store,
    review,
    workerOptions,
    media,
    submit,
    requests,
    derive,
    setTime: (time: number) => { now = time },
    run: () => review.runBatch({ stopAtMs: now + 100_000 }),
    receive: (imageId: string, suggest: 'pass' | 'risky' = 'pass') => deliverMediaReview(inbox, {
      appId: scope.appId,
      traceId: makeTraceId(imageId),
      result: { errorCode: 0, version: 2, suggest },
    }, now),
  }
}

test('同一 raw 事务中读取媒体绑定、工作和帖子暂存值，回滚后重建且主键去重', async () => {
  const { db, store, submit } = setup()
  await assert.rejects(submit(['first', 'second'], { failure: true }), /fixture submit/)
  assert.equal(db.row('media_assets', 'first')?.state, 'ready')
  assert.equal(db.row('posts', postId), undefined)
  const workId = imageReviewWorkId({ postId, revision: 1, imageId: 'first' })
  assert.equal(db.row('work_items', workId), undefined)
  await submit(['first', 'second'])
  await store.transaction(async (tx) => {
    const work = await tx.getWork(workId)
    assert.ok(work)
    await assert.rejects(tx.insertWork(work), { code: 'CONFLICT' })
    await cancelPostImageReview(tx, { postId, revision: 1, imageIds: ['first', 'second'] }, fixtureTime)
    assert.equal((await tx.getWork(workId))?.state, 'cancelled')
  })
  const cancelled = db.row('work_items', workId)
  assert.equal(cancelled?.state, 'cancelled')
  assert.equal(Object.hasOwn(cancelled!, 'openId'), false)
})

test('九图和五话题从私有到公开，两个同时完成的事务只发布一次', async () => {
  const { db, submit, receive, run, setTime, requests, media } = setup()
  const images = Array.from({ length: 9 }, (_, index) => `image-${index}`)
  await submit(images)
  assert.equal(db.row('media_uploads', storageKey('draft', ownerId, 'draft')), undefined)
  assert.equal(db.writes.filter(({ name, method }) => name === 'media_uploads' && method === 'remove').length, 10)
  const topicId = topicIdFor(topicNames[0])
  db.seed('topics', topicId, { name: 'Fiber Link', normalizedName: 'fiber link', discoverable: true, publicPostCount: 4 })
  const request = { postId, imageIds: [images[0]], view: 'public', variant: 'full' }
  await assert.rejects(media.issueImageGrant(undefined, request), { code: 'NOT_FOUND' })
  assert.equal((await run()).diagnostics.length, 0)
  assert.equal(requests.length, images.length)
  setTime(200)
  for (const image of images.slice(0, -2).reverse()) {
    await receive(image)
    await receive(image)
  }
  await run()
  assert.equal(db.row('posts', postId)?.state, 'pending')
  assert.equal(db.row('topics', topicId)?.publicPostCount, 4)
  const remaining = images.slice(-2)
  for (const image of remaining) {
    await receive(image)
  }

  const finalCommits = Promise.withResolvers<void>()
  let results = 0
  db.hooks.beforeCommit = async (changes) => {
    if (results < 2 && changes.has(`posts/${postId}`)) {
      if (++results === 2) {
        finalCommits.resolve()
      }
      await finalCommits.promise
    }
  }
  assert.deepEqual((await run()).diagnostics, [])
  assert.ok(db.conflicts() > 0)
  const published = db.row('posts', postId)
  assert.equal(published?.state, 'published')
  assert.equal(published?.publishedAtMs, 200)
  assert.deepEqual(published?.attachment, attachment)
  assert.ok(scoreAttachment(published?.attachment))
  assert.deepEqual(published?.reviewPublication, {
    revision: 1,
    attachment: true,
    images: images.map(imageId => ({ imageId, contentDigest: hash(`${imageId}/full`) })),
  })
  assert.deepEqual((published?.topics as { name: string }[]).map(({ name }) => name), ['Fiber Link', ...topicNames.slice(1)])
  assert.equal(db.row('topics', topicId)?.publicPostCount, 5)
  for (const name of topicNames) {
    const topicId = topicIdFor(normalize(name))
    assert.equal(db.row('topic_links', topicLinkIdFor(topicId, postId))?.publishedAtMs, 200)
  }
  const grant = await media.issueImageGrant(undefined, request)
  assert.equal((await media.authorizeImageRead({ token: grant.token, imageId: images[0], variant: 'full' })).status, 200)
  for (const { method, data } of db.writes.filter(write => write.name === 'moderation_inbox' && write.method !== 'add')) {
    assert.equal(method, 'update')
    assert.deepEqual(Object.keys(data).sort(), ['nextRunAtMs', 'state'])
  }
})

test('发布写入失败回滚收件、工作、公开证明和话题，随后可再次消费', async () => {
  const { db, submit, receive, run, setTime } = setup()
  await submit(['first'])
  await run()
  setTime(200)
  await receive('first')
  const inboxRow = db.row('moderation_inbox', makeTraceKey('first'))
  const workId = imageReviewWorkId({ postId, revision: 1, imageId: 'first' })
  db.hooks.write = ({ name }) => {
    if (name === 'posts') {
      throw new Error('post write failed')
    }
  }
  assert.deepEqual((await run()).diagnostics, ['maintenanceFailed'])
  assert.deepEqual(db.row('moderation_inbox', makeTraceKey('first')), inboxRow)
  assert.equal(db.row('work_items', workId)?.state, 'waiting')
  assert.equal(db.row('posts', postId)?.reviewPublication, undefined)
  assert.equal(db.row('topics', topicIdFor(topicNames[0])), undefined)
  delete db.hooks.write
  assert.deepEqual((await run()).diagnostics, [])
  assert.equal(db.row('posts', postId)?.state, 'published')
  await receive('first')
  assert.equal(db.row('moderation_inbox', makeTraceKey('first'))?.state, 'processed')
  await receive('first', 'risky')
  assert.equal(db.row('moderation_inbox', makeTraceKey('first'))?.state, 'conflict')
  await run()
  assert.equal(db.row('posts', postId)?.state, 'published')
  const archived = db.row('moderation_inbox', makeTraceKey('first'))
  assert.deepEqual(archived?.result, inboxRow?.result)
  assert.deepEqual(archived?.conflict, { receivedAtMs: 200, result: { version: 2, errorCode: 0, suggest: 'risky' } })
  assert.equal(archived?.state, 'archived')
  assert.equal(archived?.purgeAtMs, inboxRow?.purgeAtMs)
})

test('最后一图发布和先前收件的并发冲突由事务重新裁决', async () => {
  const { db, submit, receive, run, setTime } = setup()
  await submit(['first', 'last'])
  await run()
  setTime(200)
  await receive('first')
  await run()
  const atCommit = Promise.withResolvers<void>()
  const unlock = Promise.withResolvers<void>()
  db.hooks.beforeCommit = async (changes) => {
    const published = changes.get(`posts/${postId}`)
    if (published?.state === 'published') {
      atCommit.resolve()
      await unlock.promise
    }
  }
  setTime(205)
  await receive('last')
  const publishing = run()
  await atCommit.promise
  await receive('first', 'risky')
  unlock.resolve()
  assert.deepEqual((await publishing).diagnostics, [])
  assert.equal(db.row('posts', postId)?.state, 'reviewUnavailable')
  assert.deepEqual(db.row('posts', postId)?.reviewFailure, {
    code: 'REVIEW_UNAVAILABLE',
    issues: [{ field: 'imageIds', index: 0, reason: 'unavailable' }],
  })
  assert.equal(db.row('topics', topicIdFor(topicNames[0])), undefined)
})

test('已过期处理租约不能退出新租约，也不会重复发微信审核', async () => {
  const { db, submit, setTime, workerOptions, derive, requests } = setup()
  await submit(['leased'], { photosReady: false, names: [] })
  const firstProcessing = Promise.withResolvers<void>()
  const afterReclaim = Promise.withResolvers<void>()
  const older = createCommunityMediaReview({
    ...workerOptions,
    processor: {
      ...workerOptions.processor,
      async beginDerivation() {
        firstProcessing.resolve()
        await afterReclaim.promise
        return null
      },
    },
  })
  const inflight = older.runBatch({ stopAtMs: 100_000 })
  await firstProcessing.promise
  setTime(131)
  derive('leased')
  const newer = createCommunityMediaReview(workerOptions)
  assert.deepEqual((await newer.runBatch({ stopAtMs: 100_000 })).diagnostics, [])
  afterReclaim.resolve()
  assert.deepEqual((await inflight).diagnostics, [])
  assert.deepEqual(requests, ['leased'])
  const id = imageReviewWorkId({ postId, revision: 1, imageId: 'leased' })
  assert.equal(db.row('work_items', id)?.state, 'waiting')
  assert.equal((await newer.runBatch({ stopAtMs: 100_000 })).handled, 0)
})

test('隔离混合队列并在删除前重新核实留存和状态', async () => {
  const { db, store, submit, receive, run, setTime } = setup()
  await submit(['first', 'second'])
  const first = imageReviewWorkId({ postId, revision: 1, imageId: 'first' })
  const second = imageReviewWorkId({ postId, revision: 1, imageId: 'second' })
  const ownInbox = makeTraceKey('first')
  db.seed('work_items', second, { ...db.row('work_items', second), environmentId: 'wrong-env' })
  db.seed('work_items', hash('other work kind'), { ...scope, kind: 'leaderboard', state: 'pending', nextRunAtMs: 0, purgeAtMs: 0 })
  db.seed('work_items', hash('legacy'), { kind: imageReviewWorkKind, state: 'pending', nextRunAtMs: 0 })
  const otherInbox = imageReviewTraceKey('wx-other', 'trace-first')
  db.seed('moderation_inbox', otherInbox, { appId: 'wx-other', state: 'pending', nextRunAtMs: 0, purgeAtMs: 0 })
  await receive('first')
  db.hooks.afterQuery = (collection, filter, rows) =>
    collection === 'work_items' && filter.state === 'processing' ? [db.row('work_items', first)!] : rows
  const due = await store.scanDue({ nowMs: 100, limit: 99 })
  assert.deepEqual(due.map(candidate => candidate.id), [first, ownInbox].sort())
  assert.equal(db.queries.length, 6)
  assert.ok(db.queries.every(q => q.limit === 50 && JSON.stringify(q.fields) === JSON.stringify(['_id', 'nextRunAtMs'])))
  assert.equal(await store.transaction(tx => tx.getWork(second)), null)
  assert.equal(await store.transaction(tx => tx.getInbox(otherInbox)), null)
  delete db.hooks.afterQuery
  await run()
  setTime(200)
  await receive('first', 'risky')
  await run()
  assert.equal(db.row('posts', postId)?.state, 'reviewUnavailable')
  assert.equal(db.row('moderation_inbox', ownInbox)?.state, 'archived')
  const expiry = Number(db.row('work_items', first)?.purgeAtMs)
  const trace = db.row('moderation_traces', ownInbox)!
  db.hooks.afterQuery = (name, _filter, rows) => {
    if (name === 'moderation_traces') {
      db.seed(name, ownInbox, { ...trace, purgeAtMs: expiry + 1 })
    }
    return rows
  }
  assert.deepEqual(await store.purgeExpired({ nowMs: expiry, limit: 50 }), { scanned: 3, removed: 2 })
  assert.ok(db.row('moderation_traces', ownInbox))
  assert.ok(db.row('moderation_inbox', otherInbox))
  assert.ok(db.row('work_items', second))
})
