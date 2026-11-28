import { strict as assert } from 'node:assert'
// eslint-disable-next-line test/no-import-node-test -- 领域契约使用 Node 内置运行器，供存储适配器复跑。
import { test as it } from 'node:test'
import { mediaLimits } from '../../server/modules/community-media/index.ts'
import { draftId, fixture, latch, objectLeaseMs, ownerId, postId, uploadSafetyMs } from './fixture.ts'

it('清理过期预留、二十四小时未绑定已封存资产及凭证，并保留当前帖子资产', async () => {
  const f = fixture()
  const reserved = await f.stage('reserved')
  const staged = await f.stage()
  const ready = await f.media.completeImage(ownerId, { draftId, imageId: staged.imageId })
  const { imageId: boundId } = await f.ready('bound')
  const boundSource = f.copies.at(-1)?.destinationKey
  await f.publish([boundId], 0, 'published')
  const grant = await f.media.issueImageGrant(undefined, { postId, imageIds: [boundId], view: 'public', variant: 'thumb' })
  f.advance(mediaLimits.grantMs)
  assert.deepEqual(await f.media.authorizeImageRead({ token: grant.token, imageId: boundId, variant: 'thumb' }), { status: 404 })
  await f.media.cleanupMedia()
  assert.equal(f.memory.inspect().grants.size, 0)
  f.advance(mediaLimits.uploadLeaseMs - mediaLimits.grantMs)
  await f.media.cleanupMedia()
  assert.equal(f.memory.inspect().images.get(reserved.imageId)?.state, 'retired')
  assert.ok(!f.blobs.has(reserved.formFields.key))
  assert.equal(f.memory.inspect().images.get(ready.imageId)?.state, 'ready')
  f.advance(mediaLimits.readyMs - mediaLimits.uploadLeaseMs)
  await f.media.cleanupMedia()
  await f.media.cleanupMedia()
  assert.equal(f.memory.inspect().images.get(ready.imageId)?.state, 'retired')
  assert.ok(boundSource && f.blobs.has(boundSource))
  assert.equal(f.memory.inspect().images.get(boundId)?.state, 'bound')
  assert.equal(f.blobs.size, 1)
  f.advance(mediaLimits.metadataRetentionMs)
  await f.media.cleanupMedia()
  assert.equal(f.memory.inspect().images.size, 1)
})

it('孤儿先登记并等待宽限，清理工人竞态下只有当前租约的结果生效', async () => {
  const f = fixture()
  const key = 'community-media/sealed/orphan-a'
  assert.equal(await f.media.observeUnregisteredObject('another-module/data'), false)
  const staging = await f.stage()
  assert.equal(await f.media.observeUnregisteredObject(staging.formFields.key), false)
  f.blobs.set(key, { sizeBytes: 200, etag: 'old' })
  assert.equal(await f.media.observeUnregisteredObject(key), true)
  f.advance(mediaLimits.orphanGraceMs - 1)
  await f.media.cleanupMedia()
  assert.ok(f.blobs.has(key))

  const entered = latch()
  const resume = latch()
  f.hooks.beforeDelete = async ({ key: deleting }) => {
    if (deleting === key && f.deletions.filter(deletion => deletion === key).length === 1) {
      entered.release()
      await resume.promise
      throw new Error('旧租约回包超时')
    }
  }
  f.advance(1)
  const old = f.media.cleanupMedia()
  await entered.promise
  await f.media.cleanupMedia()
  assert.equal(f.deletions.filter(deletion => deletion === key).length, 1)
  f.advance(objectLeaseMs)
  await f.media.cleanupMedia()
  resume.release()
  assert.equal((await old).skipped, 1)
  const object = f.memory.inspect().objects.get(key)
  assert.equal(object?.deleted, true)
  assert.equal(object?.cleanupLease, undefined)
  assert.ok(!f.blobs.has(key))
})

it('取消已封存图片后可回收原件，延时签表单仍受安全期保护', async () => {
  const f = fixture()
  const first = await f.stage()
  await f.media.completeImage(ownerId, { draftId, imageId: first.imageId })
  const key = f.copies.at(-1)?.destinationKey
  assert.ok(key)
  await f.media.cancelImages(ownerId, { draftId, imageIds: [first.imageId] })
  await f.media.cleanupMedia()
  assert.ok(!f.blobs.has(key))
  assert.ok(f.blobs.has(first.formFields.key))
  f.advance(mediaLimits.policyMs + uploadSafetyMs)
  await f.media.cleanupMedia()
  assert.ok(!f.blobs.has(first.formFields.key))
})

it('物理删除失败可重入，连续失败有退避并停止自动领取', async () => {
  const f = fixture()
  const key = 'community-media/sealed/orphan-b'
  await f.media.observeUnregisteredObject(key)
  f.blobs.set(key, { sizeBytes: 200, etag: 'orphan' })
  f.hooks.beforeDelete = async () => {
    throw new Error('临时存储错误')
  }
  f.advance(mediaLimits.orphanGraceMs)
  for (const minutes of [1, 2, 4, 8]) {
    assert.equal((await f.media.cleanupMedia()).retry, 1)
    assert.ok(f.blobs.has(key))
    assert.equal((await f.media.cleanupMedia()).retry, 0)
    f.advance(minutes * 60_000)
  }
  assert.equal((await f.media.cleanupMedia()).paused, 1)
  assert.equal(f.memory.inspect().objects.get(key)?.cleanupPaused, true)
  f.advance(mediaLimits.orphanGraceMs)
  assert.equal((await f.media.cleanupMedia()).paused, 0)
  assert.equal(f.deletions.length, 5)
  f.hooks.beforeDelete = undefined
  assert.equal(await f.media.resumeObjectCleanup(key), true)
  assert.equal((await f.media.cleanupMedia()).cleaned, 1)
  assert.equal(await f.media.resumeObjectCleanup(key), false)
  assert.ok(!f.blobs.has(key))
})
