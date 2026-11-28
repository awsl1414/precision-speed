import type { MediaPost } from '../../server/modules/community-media/index.ts'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 领域契约使用 Node 内置运行器，供存储适配器复跑。
import { test as it } from 'node:test'
import { mediaLimits } from '../../server/modules/community-media/index.ts'
import { draftId, fixture, objectLeaseMs, ownerId, postId, testMetadata } from './fixture.ts'

function grantInput(imageId: string, view: 'mine' | 'public' | 'report' = 'public') {
  return { postId, imageIds: [imageId], variant: 'full', view, ...(view === 'report' ? { reportId: 'report-a' } : {}) }
}

async function derive(f: ReturnType<typeof fixture>, imageId: string, revision = 1) {
  const target = { postId, revision, imageId }
  const attempt = await f.media.beginDerivation(target)
  assert.ok(attempt)
  for (const [variant, key] of Object.entries(attempt.keys)) {
    const metadata = testMetadata()[variant as 'full' | 'thumb']
    f.blobs.set(key, { etag: 'clean', sizeBytes: metadata.sizeBytes, bytes: 'sanitized' })
  }
  assert.equal(await f.media.commitDerivation(target, attempt.attemptId, testMetadata()), true)
  return attempt
}

async function changePost(f: ReturnType<typeof fixture>, change: Partial<MediaPost>) {
  await f.memory.transaction(async (tx) => {
    const post = await tx.getPost(postId)
    assert.ok(post)
    tx.putPost({ ...post, ...change })
  })
}

it('提交原子绑定草稿资产，回滚保留原草稿，替换区分旧版本和仍引用的资产', async () => {
  const f = fixture()
  const { imageId: first } = await f.ready()
  const { imageId: second } = await f.ready('local-b')
  const snapshot = f.memory.inspect()
  await assert.rejects(f.memory.transaction(async (tx) => {
    await f.media.bindPostImages(tx, { ownerId, draftId, postId, expectedRevision: 0, imageIds: [first, second] })
    tx.putPost({ ownerId, postId, revision: 1, state: 'pending', imageIds: [first, second] })
    throw new Error('提交失败')
  }), /提交失败/)
  assert.deepEqual(f.memory.inspect(), snapshot)
  assert.equal((await f.reserve()).uploaded, true)
  await assert.rejects(f.memory.transaction(tx => f.media.bindPostImages(tx, {
    ownerId,
    draftId: 'other-draft',
    postId,
    expectedRevision: 0,
    imageIds: [first],
  })), { code: 'MEDIA_INVALID' })
  await f.publish([first, second])
  assert.deepEqual(await f.media.cancelImages(ownerId, { draftId, imageIds: [first] }), { cancelledImageIds: [] })
  const old = await f.media.beginDerivation({ postId, revision: 1, imageId: second })
  assert.ok(old)
  await derive(f, first)
  const { imageId: third } = await f.ready('local-c')
  await assert.rejects(f.publish([third, second], 1), { code: 'CONFLICT' })
  await changePost(f, { state: 'reviewUnavailable' })
  await f.publish([third, second], 1)
  assert.equal(await f.media.commitDerivation({ postId, revision: 1, imageId: second }, old.attemptId, testMetadata()), false)
  assert.equal(await f.media.beginDerivation({ postId, revision: 1, imageId: first }), null)
  await derive(f, second, 2)
  const data = f.memory.inspect()
  assert.deepEqual(data.posts.get(postId)?.imageIds, [third, second])
  assert.equal(data.images.get(first)?.state, 'retired')
  assert.equal(data.images.get(second)?.state, 'bound')
  await assert.rejects(f.publish([third], 1), { code: 'CONFLICT' })
})

it('签发只存凭证摘要，动态核验同一帖与版本、图片和变体并返回净化对象', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  const { imageId: second } = await f.ready('local-b')
  await f.publish([imageId, second])
  await assert.rejects(f.media.issueImageGrant(undefined, grantInput(imageId)), { code: 'NOT_FOUND' })
  await changePost(f, { state: 'published' })
  await assert.rejects(f.media.issueImageGrant(undefined, { ...grantInput(imageId), imageIds: [imageId, 'fake'] }), { code: 'NOT_FOUND' })
  const grant = await f.media.issueImageGrant(undefined, { ...grantInput(imageId), imageIds: [imageId, second] })
  assert.equal(grant.expiresAtMs, f.now() + 90_000)
  assert.deepEqual(grant.images, [imageId, second].map(id => ({ imageId: id, url: `https://media.example.test/v1/community/image/${id}/full` })))
  const digest = createHash('sha256').update(grant.token).digest('hex')
  assert.deepEqual([...f.memory.inspect().grants.keys()], [digest])
  assert.ok(!JSON.stringify(f.memory.inspect().grants.get(digest)).includes(grant.token))

  const read = { token: grant.token, imageId, variant: 'full' }
  assert.deepEqual(await f.media.authorizeImageRead(read), { status: 404 })
  const derived = await derive(f, imageId)
  assert.deepEqual(await f.media.authorizeImageRead(read), { status: 200, objectKey: derived.keys.full, mime: 'image/png', sizeBytes: 256 })
  assert.deepEqual(await f.media.authorizeImageRead({ ...read, variant: 'thumb' }), { status: 404 })
  assert.deepEqual(await f.media.authorizeImageRead({ ...read, imageId: 'fake' }), { status: 404 })
  f.memory.failNextTransaction(new Error('数据库原始诊断'))
  assert.deepEqual(await f.media.authorizeImageRead(read), { status: 503 })
  assert.ok(!JSON.stringify(grant).includes(derived.keys.full))
  await changePost(f, { imageIds: [second] })
  assert.deepEqual(await f.media.authorizeImageRead(read), { status: 404 })
  await changePost(f, { imageIds: [imageId, second], revision: 2 })
  assert.deepEqual(await f.media.authorizeImageRead(read), { status: 404 })
})

it('作者会话注销、到期和换号即时拒绝，举报范围复核角色和同一帖子', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  await f.publish([imageId])
  await derive(f, imageId)
  await f.memory.transaction(async (tx) => {
    tx.putSession('session-author', { userId: ownerId, expiresAtMs: f.now() + 60_000, revokedAtMs: null })
    tx.putSession('session-other', { userId: 'other', expiresAtMs: f.now() + 60_000, revokedAtMs: null })
    tx.putSession('session-maintainer', { userId: 'maintainer', expiresAtMs: f.now() + 60_000, revokedAtMs: null })
    tx.putReport('report-a', { targetType: 'post', targetId: postId })
    tx.setMaintainer('maintainer', true)
  })
  await assert.rejects(f.media.issueImageGrant(undefined, grantInput(imageId, 'mine')), { code: 'AUTH_REQUIRED' })
  await assert.rejects(f.media.issueImageGrant('session-other', grantInput(imageId, 'mine')), { code: 'NOT_FOUND' })
  await assert.rejects(f.media.issueImageGrant('session-other', grantInput(imageId, 'report')), { code: 'NOT_FOUND' })
  const mine = await f.media.issueImageGrant('session-author', grantInput(imageId, 'mine'))
  const report = await f.media.issueImageGrant('session-maintainer', grantInput(imageId, 'report'))
  const authorize = async (token: string) => (await f.media.authorizeImageRead({ token, imageId, variant: 'full' })).status
  assert.equal(await authorize(mine.token), 200)
  assert.equal(await authorize(report.token), 200)
  await f.memory.transaction(async (tx) => {
    tx.putSession('session-author', { userId: ownerId, expiresAtMs: f.now() + 60_000, revokedAtMs: f.now() })
    tx.setMaintainer('maintainer', false)
  })
  assert.equal(await authorize(mine.token), 404)
  assert.equal(await authorize(report.token), 404)

  await f.memory.transaction(async (tx) => {
    tx.putSession('session-author', { userId: 'other', expiresAtMs: f.now() + 60_000, revokedAtMs: null })
    tx.putReport('report-a', { targetType: 'reply', targetId: postId })
    tx.setMaintainer('maintainer', true)
  })
  assert.equal(await authorize(mine.token), 404)
  assert.equal(await authorize(report.token), 404)
  await f.memory.transaction(async (tx) => {
    tx.putReport('report-a', { targetType: 'post', targetId: 'another-post' })
  })
  assert.equal(await authorize(report.token), 404)
  await f.memory.transaction(async (tx) => {
    tx.putReport('report-a', { targetType: 'post', targetId: postId })
  })
  f.advance(60_000)
  assert.equal(await authorize(report.token), 404)
})

it('下架和删除即时吊销公开和本人凭证，举报凭证随版本更新并保留净化证据', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  await f.publish([imageId], 0, 'published')
  const derived = await derive(f, imageId)
  const binding = { postId, revision: 1, imageId }
  await f.memory.transaction(async (tx) => {
    tx.putSession('author', { userId: ownerId, expiresAtMs: f.now() + 90_000, revokedAtMs: null })
    tx.putSession('keeper', { userId: 'keeper', expiresAtMs: f.now() + 90_000, revokedAtMs: null })
    tx.setMaintainer('keeper', true)
    tx.putReport('report-a', { targetType: 'post', targetId: postId })
    tx.setEvidenceHold(binding, null)
  })
  const pub = await f.media.issueImageGrant(undefined, grantInput(imageId))
  const mine = await f.media.issueImageGrant('author', grantInput(imageId, 'mine'))
  const report = await f.media.issueImageGrant('keeper', grantInput(imageId, 'report'))
  const authorize = async (token: string) => (await f.media.authorizeImageRead({ token, imageId, variant: 'full' })).status
  await changePost(f, { state: 'takenDown' })
  assert.equal(await authorize(pub.token), 404)
  assert.equal(await authorize(mine.token), 404)
  assert.equal(await authorize(report.token), 200)
  await changePost(f, { state: 'published' })
  await f.memory.transaction(async (tx) => {
    const post = await tx.getPost(postId)
    assert.ok(post)
    await f.media.removePostImages(tx, binding)
    tx.putPost({ ...post, revision: 2, state: 'deleted' })
  })
  assert.equal(await authorize(report.token), 404)
  const retained = await f.media.issueImageGrant('keeper', grantInput(imageId, 'report'))
  assert.equal(await authorize(retained.token), 200)
  assert.equal(f.memory.inspect().images.get(imageId)?.state, 'bound')

  await f.memory.transaction(async (tx) => {
    tx.setEvidenceHold(binding, f.now())
    await f.media.releaseRemovedPostImages(tx, { postId, revision: 2 })
  })
  assert.equal(await authorize(retained.token), 404)
  f.advance(mediaLimits.orphanGraceMs)
  await f.media.cleanupMedia()
  assert.ok(!f.blobs.has(derived.keys.full))
})

it('产物尝试抢占遵循租约，迟到或重复的结果无法覆盖有效产物', async () => {
  const f = fixture()
  const { imageId } = await f.ready()
  await f.publish([imageId])
  const target = { postId, imageId, revision: 1 }
  const first = await f.media.beginDerivation(target)
  assert.ok(first)
  assert.equal(await f.media.beginDerivation(target), null)
  f.advance(objectLeaseMs)
  const second = await derive(f, imageId)
  assert.notEqual(second.keys.full, first.keys.full)
  assert.equal(await f.media.commitDerivation(target, first.attemptId, testMetadata()), false)
  assert.equal(await f.media.commitDerivation(target, second.attemptId, testMetadata()), false)
  await f.media.cleanupMedia()
  assert.ok(f.blobs.has(first.sealed.key))
  f.advance(objectLeaseMs)
  await f.media.cleanupMedia()
  assert.ok(!f.blobs.has(first.sealed.key))
  assert.ok(f.blobs.has(second.keys.full))
})
