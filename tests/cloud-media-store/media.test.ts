/* eslint-disable test/no-import-node-test -- 服务端契约在云函数目标 Node.js 上直接运行。 */
import type { MediaCloudbaseCollections, MediaCloudbaseRunner } from '../../server/adapters/cloudbase/business/media-database.ts'
import type { ModerationCloudbaseTransaction } from '../../server/adapters/cloudbase/business/moderation-store.ts'
import type { PostRecord } from '../../server/modules/community/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cloudbaseCommunityMediaTransactions } from '../../server/adapters/cloudbase/business/media-assembly.ts'
import { cloudbaseMediaRunner, nodeCloudbaseMediaCollections } from '../../server/adapters/cloudbase/business/media-database.ts'
import { storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { createCloudbaseMediaStore } from '../../server/adapters/cloudbase/business/media-store.ts'
import { createCommunityMedia, mediaLimits } from '../../server/modules/community-media/index.ts'
import { tokenDigest } from '../../server/modules/community-media/internal.ts'
import { hashIdentitySessionToken } from '../../server/modules/identity/index.ts'
import { moderationCaseId, moderationRetentionMs } from '../../server/modules/moderation/cases.ts'
import { appId, cloudbaseFixture, environmentId } from '../cloud-community-route/cloudbase-fixture.ts'
import { draftId, objectLeaseMs, ownerId, postId, reservation, testMetadata, uploadSafetyMs } from '../community-media-server/fixture.ts'

const scope = { appId, environmentId }
const postTarget = { targetType: 'post', targetId: postId } as const

function fixture() {
  const sdk = cloudbaseFixture()
  const runTransaction: MediaCloudbaseRunner = cloudbaseMediaRunner(() => sdk.database, (tx: MediaCloudbaseCollections) => tx)
  const makeStore = (storeScope = scope) => createCloudbaseMediaStore({ scope: storeScope, getDatabase: () => sdk.database, runTransaction })
  const store = makeStore()
  const blobs = new Map<string, { sizeBytes: number, etag: string }>()
  const deleted: string[] = []
  let calls = 0
  let copies = 0

  const media = createCommunityMedia({
    store,
    now: sdk.now,
    randomId: () => `generated-${++calls}`,
    bucket: 'test-bucket',
    downloadBaseUrl: 'https://example.test/v1/community/image',
    objectLeaseMs,
    uploadSafetyMs,
    storage: {
      async signPost() {
        assert.equal(sdk.inTransaction(), false)
        return { uploadUrl: 'https://private.test', formFields: { signature: 'fixture' } }
      },
      async head(key) {
        assert.equal(sdk.inTransaction(), false)
        return blobs.get(key) ?? null
      },
      async copyIfMatch({ sourceKey, destinationKey, sourceETag }) {
        assert.equal(sdk.inTransaction(), false)
        copies++
        const source = blobs.get(sourceKey)
        if (source?.etag !== sourceETag) {
          return 'source-changed'
        }
        assert.equal(sdk.records.get(`media_objects/${storageKey('object', environmentId, destinationKey)}`)?.outcome, 'pending')
        blobs.set(destinationKey, source)
        return 'copied'
      },
      async deleteObject({ key }) {
        assert.equal(sdk.inTransaction(), false)
        assert.ok(sdk.records.get(`media_objects/${storageKey('object', environmentId, key)}`)?.cleanupLease)
        deleted.push(key)
        blobs.delete(key)
      },
    },
  })

  function assembled<T>(work: (ports: ReturnType<typeof cloudbaseCommunityMediaTransactions>) => Promise<T>) {
    return sdk.database.runTransaction((tx: ModerationCloudbaseTransaction & MediaCloudbaseCollections) => work(cloudbaseCommunityMediaTransactions(tx, scope, media)), 0)
  }

  async function reserve(localImageId = 'local-a') {
    const { slots: [slot] } = await media.reserveImages(ownerId, { draftId, images: [reservation(localImageId)] })
    assert.ok(slot)
    return slot
  }

  async function ready(localImageId?: string) {
    const slot = await reserve(localImageId)
    assert.equal(slot.uploaded, false)
    blobs.set(slot.formFields.key, { sizeBytes: 200, etag: '"staging"' })
    await media.completeImage(ownerId, { draftId, imageId: slot.imageId })
    return slot
  }

  function post(fields: Partial<PostRecord> = {}): PostRecord {
    return {
      postId,
      ownerId,
      nickname: '作者',
      title: '宽带体验',
      body: '正文',
      category: 'networkExperience',
      submittedAtMs: sdk.now(),
      revision: 1,
      replyCount: 0,
      state: 'pending',
      ...fields,
    }
  }

  async function publish(imageId: string) {
    await assembled(async ({ community, media: tx }) => {
      await media.bindPostImages(tx, { ownerId, draftId, postId, expectedRevision: 0, imageIds: [imageId] })
      await community.putPost(post({ imageIds: [imageId] }))
    })
    const target = { postId, revision: 1, imageId }
    const claim = await media.beginDerivation(target)
    assert.ok(claim)
    assert.equal(await media.commitDerivation(target, claim.attemptId, testMetadata()), true)
    assert.equal(await media.commitDerivation(target, claim.attemptId, testMetadata()), false)
    await assembled(({ community }) => community.putPost(post({ state: 'published', publishedAtMs: sdk.now(), imageIds: [imageId] })))
    return claim.keys
  }

  function seed(name: string, id: string, fields: Record<string, unknown>) {
    sdk.records.set(`${name}/${id}`, { ...fields, _id: id })
  }

  return { sdk, store, makeStore, media, assembled, reserve, ready, post, publish, seed, deleted, copies: () => copies }
}

test('确定槽位并发重放和九图上限，封存与取消持久幂等', async () => {
  const f = fixture()
  const [a, b] = await Promise.all([f.reserve(), f.reserve()])
  assert.equal(a.imageId, b.imageId)
  assert.ok(f.sdk.scopes.rollbacks > 0)
  await assert.rejects(f.media.reserveImages(ownerId, { draftId, images: [{ ...reservation(), sizeBytes: 201 }] }), { code: 'CONFLICT' })
  await f.media.reserveImages(ownerId, { draftId, images: Array.from({ length: 7 }, (_, index) => reservation(`extra-${index}`)) })
  const contention = await Promise.allSettled([f.reserve('ninth-a'), f.reserve('ninth-b')])
  assert.equal(contention.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(contention.filter(item => item.status === 'rejected' && item.reason.code === 'BAD_REQUEST').length, 1)
  assert.equal((await f.store.transaction(tx => tx.getDraftSlots(ownerId, draftId))).length, 9)

  assert.equal(a.uploaded, false)
  const slotKey = `media_uploads/${storageKey('slot', ownerId, draftId, a.localImageId)}`
  assert.equal(f.sdk.records.get(slotKey)?.stagingKey, a.formFields.key)
  assert.equal(f.sdk.records.get(slotKey)?.uploadUntilMs, f.sdk.now() + mediaLimits.uploadLeaseMs)
  const sealed = await f.ready()
  const complete = { draftId, imageId: sealed.imageId }
  assert.deepEqual(await f.media.completeImage(ownerId, complete), { imageId: a.imageId, state: 'ready', expiresAtMs: f.sdk.now() + mediaLimits.readyMs })
  assert.equal(f.copies(), 1)
  assert.equal(f.sdk.records.get(slotKey)?.state, 'ready')
  assert.equal(f.sdk.records.get(slotKey)?.cleanupAtMs, f.sdk.now() + mediaLimits.readyMs)
  await assert.rejects(f.media.completeImage('other', complete), { code: 'NOT_FOUND' })
  assert.deepEqual(await f.store.transaction(tx => tx.getDraftSlots('other', draftId)), [])

  const cancel = { draftId, imageIds: [a.imageId] }
  assert.deepEqual(await f.media.cancelImages('other', cancel), { cancelledImageIds: [] })
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.media.cancelImages(ownerId, cancel), { cancelledImageIds: [a.imageId] })
  }
  assert.equal(f.sdk.records.has(slotKey), false)
  const retired = f.sdk.records.get(`media_assets/${a.imageId}`)
  assert.equal(retired?.state, 'retired')
  assert.equal(Object.hasOwn(retired!, 'stagingKey'), false)
  assert.notEqual((await f.reserve()).imageId, a.imageId)
})

test('缺失键、回调错误和未知的提交结果维持可重放边界', async () => {
  const f = fixture()
  await f.store.transaction(async (tx) => {
    const missing = 'f'.repeat(64)
    assert.equal(await tx.getImage('absent'), null)
    assert.equal(await tx.getGrant(missing), null)
    assert.equal(await tx.getSession(missing), null)
    assert.equal(await tx.getPost('absent'), null)
    assert.equal(await tx.getReport('absent', f.sdk.now()), null)
    assert.equal(await tx.isMaintainer('absent'), false)
    await tx.deleteGrant(missing)
    await tx.deleteImage('absent')
    await tx.deleteObject('community-media/staging/absent')
  })
  assert.equal(f.sdk.operations.some(action => action.operation === 'remove'), false)

  f.sdk.hooks.beforeCommit = () => {
    throw Object.assign(new Error('unknown'), { code: 'FIXTURE_RESULT_LOST' })
  }
  const transactions = f.sdk.scopes.transactions
  await assert.rejects(f.reserve(), { code: 'FIXTURE_RESULT_LOST' })
  assert.equal(f.sdk.scopes.transactions, transactions + 1)
  assert.equal(f.sdk.records.size, 0)

  f.sdk.hooks.beforeCommit = undefined
  let conflicts = 0
  f.sdk.hooks.operation = (operation) => {
    if (operation.collection === 'media_assets' && operation.operation === 'add' && conflicts++ === 0) {
      throw Object.assign(new Error('document conflict'), { errCode: -501001 })
    }
  }
  await f.reserve()
  assert.equal(conflicts, 2)
})

test('发帖绑定、作者移除和举报下架与原始事务一起回滚', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  await assert.rejects(f.assembled(async ({ community, media }) => {
    await f.media.bindPostImages(media, { ownerId, draftId, postId, expectedRevision: 0, imageIds: [imageId] })
    await community.putPost(f.post({ imageIds: [imageId] }))
    throw new Error('reject receipt')
  }), /reject receipt/)
  assert.equal((await f.store.transaction(tx => tx.getImage(imageId)))?.state, 'ready')
  assert.equal(await f.store.transaction(tx => tx.getPost(postId)), null)
  assert.equal((await f.store.transaction(tx => tx.getDraftSlots(ownerId, draftId))).length, 1)

  await f.publish(imageId)
  const before = structuredClone(f.sdk.records)
  const removed = f.post({ state: 'deleted', deletedAtMs: f.sdk.now(), revision: 2, imageIds: [imageId] })
  const takenDown = f.post({ state: 'takenDown', revision: 2, imageIds: [imageId] })
  for (const mode of ['author', 'moderation'] as const) {
    await assert.rejects(f.assembled(async ({ community, moderation, media }) => {
      if (mode === 'author') {
        await community.putPost(removed)
      }
      else {
        await moderation.putPost(takenDown)
      }
      assert.equal((await media.getImage(imageId))?.state, 'retired')
      throw new Error('reject removal')
    }), /reject removal/)
    assert.deepEqual(f.sdk.records, before)
  }
  await f.assembled(({ community }) => community.putPost(removed))
  assert.equal((await f.store.transaction(tx => tx.getImage(imageId)))?.state, 'retired')
})

test('读图复核当前主帖、净化登记、会话范围和维护角色，举报证据到期即时拒绝', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  const keys = await f.publish(imageId)
  f.seed('posts', 'old-post', { ownerId, state: 'published', revision: 1 })
  assert.deepEqual((await f.store.transaction(tx => tx.getPost('old-post')))?.imageIds, [])
  const sessionId = hashIdentitySessionToken('fixture-session-token')
  const session = { appId, environmentId, userId: ownerId, expiresAtMs: f.sdk.now() + 60_000, revokedAtMs: null }
  f.seed('sessions', sessionId, session)
  f.seed('maintainers', ownerId, { enabled: true })
  f.seed('reports', 'report-a', postTarget)
  f.seed('reports', 'reply-report', { targetType: 'reply', targetId: 'reply-a' })
  const caseId = moderationCaseId(postTarget)
  f.seed('report_cases', caseId, { ...postTarget, state: 'pending', targetRevision: 1, preview: '需核查' })
  const publicInput = { postId, imageIds: [imageId], variant: 'full', view: 'public' }
  const mineInput = { ...publicInput, view: 'mine' }
  const reportInput = { ...publicInput, view: 'report', reportId: 'report-a' }
  const publicGrant = await f.media.issueImageGrant(undefined, publicInput)
  const mineGrant = await f.media.issueImageGrant(sessionId, mineInput)
  const reportGrant = await f.media.issueImageGrant(sessionId, reportInput)
  const authorize = (token: string) => f.media.authorizeImageRead({ token, imageId, variant: 'full' })
  assert.deepEqual(await authorize(publicGrant.token), { status: 200, objectKey: keys.full, mime: 'image/png', sizeBytes: 256 })
  const derivedId = storageKey('object', environmentId, keys.full)
  const objectRecord = f.sdk.records.get(`media_objects/${derivedId}`)
  assert.ok(objectRecord)
  f.sdk.records.delete(`media_objects/${derivedId}`)
  assert.deepEqual(await authorize(publicGrant.token), { status: 404 })
  f.seed('media_objects', derivedId, { ...objectRecord, environmentId: 'other-env' })
  assert.deepEqual(await authorize(publicGrant.token), { status: 503 })
  f.seed('media_objects', derivedId, objectRecord)
  assert.ok(f.sdk.records.has(`image_grants/${tokenDigest(publicGrant.token)}`))
  assert.equal(JSON.stringify([...f.sdk.records]).includes(publicGrant.token), false)
  assert.equal(JSON.stringify([...f.sdk.records]).includes('fixture-session-token'), false)
  await assert.rejects(f.media.issueImageGrant(sessionId, { ...reportInput, reportId: 'reply-report' }), { code: 'NOT_FOUND' })
  f.seed('reports', 'other-report', { ...postTarget, targetId: 'other-post' })
  await assert.rejects(f.media.issueImageGrant(sessionId, { ...reportInput, reportId: 'other-report' }), { code: 'NOT_FOUND' })
  for (const changed of [
    { userId: 'different-user' },
    { appId: 'different-app' },
    { environmentId: 'different-env' },
    { revokedAtMs: f.sdk.now() },
    { expiresAtMs: f.sdk.now() },
  ]) {
    f.seed('sessions', sessionId, { ...session, ...changed })
    assert.deepEqual(await authorize(mineGrant.token), { status: 404 })
  }
  f.seed('sessions', sessionId, session)
  f.seed('maintainers', ownerId, { enabled: false })
  const beforeRevokedRead = f.sdk.operations.length
  assert.deepEqual(await authorize(reportGrant.token), { status: 404 })
  assert.ok(f.sdk.operations.slice(beforeRevokedRead).every(({ collection }) => collection !== 'reports' && collection !== 'report_cases'))
  assert.equal((await authorize(mineGrant.token)).status, 200)
  f.seed('maintainers', ownerId, { enabled: true })
  f.seed('report_cases', caseId, { ...postTarget, state: 'pending', targetRevision: 2, preview: '版本不符' })
  assert.deepEqual(await authorize(reportGrant.token), { status: 404 })
  f.seed('report_cases', caseId, { ...postTarget, state: 'pending', targetRevision: 1, preview: '需核查' })

  f.sdk.advance(mediaLimits.grantMs)
  assert.deepEqual(await authorize(publicGrant.token), { status: 404 })
  assert.ok(f.sdk.records.has(`image_grants/${tokenDigest(publicGrant.token)}`))
  f.seed('sessions', sessionId, { ...session, expiresAtMs: f.sdk.now() + 60_000 })
  const currentPublic = await f.media.issueImageGrant(undefined, publicInput)
  const currentMine = await f.media.issueImageGrant(sessionId, mineInput)
  const currentReport = await f.media.issueImageGrant(sessionId, reportInput)

  const processedAtMs = f.sdk.now()
  const purgeAtMs = processedAtMs + moderationRetentionMs
  await f.assembled(async ({ moderation }) => {
    await moderation.putPost(f.post({ state: 'takenDown', revision: 2, imageIds: [imageId] }))
    await moderation.putCase({ ...postTarget, state: 'processed', outcome: 'takenDown', preview: '需核查', targetRevision: 1, processedAtMs, purgeAtMs })
    await moderation.stageTakeDownEffects({ ...postTarget, targetRevision: 1, processedAtMs, purgeAtMs })
  })
  for (const token of [currentPublic.token, currentMine.token, currentReport.token]) {
    assert.deepEqual(await authorize(token), { status: 404 })
  }
  assert.equal((await f.store.transaction(tx => tx.getImage(imageId)))?.state, 'bound')
  assert.equal(await f.store.transaction(tx => tx.hasEvidenceHold({ postId, revision: 2, imageId }, f.sdk.now())), true)
  f.sdk.advance(moderationRetentionMs - 1)
  f.seed('sessions', sessionId, { ...session, expiresAtMs: f.sdk.now() + 60_000 })
  const evidenceGrant = await f.media.issueImageGrant(sessionId, reportInput)
  assert.equal((await authorize(evidenceGrant.token)).status, 200)
  f.sdk.advance(1)
  assert.deepEqual(await authorize(evidenceGrant.token), { status: 404 })
  await assert.rejects(f.media.issueImageGrant(sessionId, reportInput), { code: 'NOT_FOUND' })
  await f.store.transaction(tx => f.media.releaseRemovedPostImages(tx, { postId, revision: 2 }))
  assert.equal((await f.store.transaction(tx => tx.getImage(imageId)))?.state, 'retired')
  assert.equal((await f.store.transaction(tx => tx.getObject(keys.full)))?.cleanupAtMs, f.sdk.now())
})

test('清理按各索引到期时间合并，有界扫描并按环境隔离对象；领取时重读租约', async () => {
  const f = fixture()
  const slot = await f.reserve()
  const now = f.sdk.now()
  const first = 'community-media/staging/first'
  const otherEnvironment = 'other-environment'
  const other = f.makeStore({ ...scope, environmentId: otherEnvironment })
  const grant = 'a'.repeat(64)
  await f.store.transaction(async (tx) => {
    await tx.putObject({ key: first, kind: 'orphan', cleanupAtMs: now - 2 })
    await tx.putObject({ key: 'community-media/derived/idle/full', kind: 'derived', cleanupAtMs: null })
    await tx.putObject({ key: 'community-media/staging/leased', kind: 'orphan', cleanupAtMs: now + 1, cleanupLease: { id: 'worker', untilMs: now + 1 } })
    await tx.putGrant({ digest: grant, postId, revision: 1, imageIds: [slot.imageId], variant: 'thumb', view: 'public', expiresAtMs: now - 1 })
  })
  await other.transaction(tx => tx.putObject({ key: first, kind: 'orphan', cleanupAtMs: now - 10 }))
  assert.equal((await other.transaction(tx => tx.getObject(first)))?.cleanupAtMs, now - 10)
  assert.deepEqual(await other.scanCleanup({ nowMs: now, limit: 1 }), [{ kind: 'object', id: first }])
  f.sdk.queries.length = 0
  assert.deepEqual(await f.store.scanCleanup({ nowMs: now, limit: 2 }), [{ kind: 'object', id: first }, { kind: 'grant', id: grant }])
  assert.equal(f.sdk.queries.length, 5)
  assert.deepEqual(f.sdk.queries.slice(0, 3).map(({ filter }) => (filter as { state: string }).state), ['reserved', 'ready', 'retired'])
  for (const { collection, limit, order, projection } of f.sdk.queries) {
    const dateField = collection === 'image_grants' ? 'expiresAtMs' : 'cleanupAtMs'
    assert.equal(limit, 2)
    assert.deepEqual(order, [[dateField, 'asc'], ['_id', 'asc']])
    assert.equal(projection[dateField], true)
  }
  await assert.rejects(f.store.scanCleanup({ nowMs: now, limit: 51 }), RangeError)
  assert.deepEqual(await f.media.cleanupMedia(2), { cleaned: 2, skipped: 0, retry: 0, paused: 0 })
  assert.deepEqual(f.deleted, [first])
  const removed = await f.store.transaction(tx => tx.getObject(first))
  assert.equal(removed?.deleted, true)
  assert.equal(Object.hasOwn(removed!, 'cleanupLease'), false)
  assert.equal(await f.store.transaction(tx => tx.getGrant(grant)), null)
  f.sdk.advance(1)
  f.sdk.hooks.projected = (collection) => {
    if (collection === 'media_objects') {
      const key = 'community-media/staging/leased'
      const id = storageKey('object', environmentId, key)
      const untilMs = f.sdk.now() + objectLeaseMs
      f.seed(collection, id, { key, kind: 'orphan', environmentId, state: 'scheduled', cleanupAtMs: untilMs, cleanupLease: { id: 'new-worker', untilMs } })
    }
  }
  assert.deepEqual(await f.media.cleanupMedia(2), { cleaned: 0, skipped: 1, retry: 0, paused: 0 })
  assert.deepEqual(f.deleted, [first])
  f.sdk.hooks.projected = undefined

  f.sdk.advance(mediaLimits.uploadLeaseMs - 1)
  await assert.rejects(f.media.completeImage(ownerId, { draftId, imageId: slot.imageId }), { code: 'UPLOAD_EXPIRED' })
  assert.ok((await f.store.scanCleanup({ nowMs: f.sdk.now(), limit: 50 })).some(row => row.kind === 'image' && row.id === slot.imageId))
  await f.media.cleanupMedia()
  assert.deepEqual(await f.store.transaction(tx => tx.getDraftSlots(ownerId, draftId)), [])
})

test('Node SDK 直连端口转换保持主键缺失、替换和删除语义', async () => {
  const sdk = cloudbaseFixture()
  const runTransaction = cloudbaseMediaRunner(() => sdk.database, (tx: MediaCloudbaseCollections) => nodeCloudbaseMediaCollections({
    collection(name) {
      assert.ok(name === 'media_objects' || name === 'image_grants' || name === 'media_assets' || name === 'media_uploads')
      const collection = tx.collection(name)
      return {
        doc(id) {
          const document = collection.doc(id)
          return {
            get: () => document.get(),
            async set(data) { return (await document.set({ data })).stats },
            async remove() { return { deleted: (await document.remove()).stats.removed } },
          }
        },
        async add(data) {
          assert.equal(typeof data._id, 'string')
          return { id: (await collection.add({ data: { ...data, _id: data._id as string } }))._id }
        },
      }
    },
  }))
  const store = createCloudbaseMediaStore({ scope, runTransaction, getDatabase: () => sdk.database })
  const key = 'community-media/sealed/scope-test'
  await store.transaction(async (tx) => {
    assert.equal(await tx.getObject(key), null)
    await tx.putObject({ kind: 'orphan', key, cleanupAtMs: 100 })
    await tx.putObject({ kind: 'orphan', key, cleanupAtMs: 200 })
  })
  assert.equal((await store.transaction(tx => tx.getObject(key)))?.cleanupAtMs, 200)
  await store.transaction(tx => tx.deleteObject(key))
  assert.equal(await store.transaction(tx => tx.getObject(key)), null)
})
