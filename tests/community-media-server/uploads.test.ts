import { strict as assert } from 'node:assert'
// eslint-disable-next-line test/no-import-node-test -- 领域契约使用 Node 内置运行器，供存储适配器复跑。
import { test as it } from 'node:test'
import { mediaLimits } from '../../server/modules/community-media/index.ts'
import { draftId, fixture, latch, objectLeaseMs, ownerId, reservation, uploadSafetyMs } from './fixture.ts'

it('同用户草稿同本图并发预留复用同一槽位，表单限定桶、准确键及五分钟有效期', async () => {
  const f = fixture()
  const now = f.now()
  const [first, second] = await Promise.all([f.reserve(), f.reserve()])
  assert.equal(first.uploaded, false)
  assert.deepEqual(first, second)
  assert.deepEqual(f.policies, Array.from({ length: 2 }, () => ({
    bucket: 'private-media-test',
    expiresAtMs: now + 300_000,
    contentLengthRange: [1, 20_000_000],
    fixedFields: { 'key': first.formFields.key, 'Content-Type': 'image/png', 'success_action_status': '204' },
  })))
  assert.match(first.formFields.key, /^community-media\/staging\//)
  assert.equal(f.memory.inspect().images.size, 1)

  f.advance(14 * 60_000)
  const nearEnd = await f.reserve()
  assert.equal(nearEnd.imageId, first.imageId)
  assert.equal(nearEnd.expiresAtMs, now + 15 * 60_000)
  f.advance(60_000)
  await assert.rejects(f.media.completeImage(ownerId, { draftId, imageId: first.imageId }), { code: 'UPLOAD_EXPIRED' })
  const renewed = await f.reserve()
  assert.equal(renewed.uploaded, false)
  assert.notEqual(renewed.imageId, first.imageId)
  assert.notEqual(renewed.formFields.key, first.formFields.key)
})

it('跨用户和草稿隔离，逐项校验并以事务限制同草稿九个有效槽位', async () => {
  const f = fixture()
  const upload = await f.stage()
  const input = { draftId, imageId: upload.imageId }
  await assert.rejects(f.media.completeImage('other-user', input), { code: 'NOT_FOUND' })
  await assert.rejects(f.media.completeImage(ownerId, { ...input, draftId: 'draft-other' }), { code: 'NOT_FOUND' })
  await assert.rejects(f.media.reserveImages(null, { draftId, images: [] }), { code: 'AUTH_REQUIRED' })
  const other = await f.media.reserveImages('other-user', { draftId, images: [reservation()] })
  assert.notEqual(other.slots[0]?.imageId, upload.imageId)
  assert.deepEqual(await f.media.cancelImages('other-user', { draftId, imageIds: [upload.imageId] }), { cancelledImageIds: [] })

  const before = f.memory.inspect()
  for (const candidate of [{ ...reservation(), sizeBytes: 0 }, { ...reservation(), sizeBytes: 20_000_001 }, { ...reservation(), mime: 'image/gif' }]) {
    await assert.rejects(f.media.reserveImages(ownerId, { draftId, images: [candidate] }), { code: 'MEDIA_INVALID' })
  }
  await assert.rejects(f.media.reserveImages(ownerId, { draftId, images: [reservation(), reservation()] }), { code: 'BAD_REQUEST' })
  await assert.rejects(f.media.reserveImages(ownerId, { draftId, images: [{ ...reservation(), key: 'private-path' }] }), { code: 'BAD_REQUEST' })
  await assert.rejects(f.media.reserveImages(ownerId, { draftId, images: [{ ...reservation(), sizeBytes: 201 }] }), { code: 'CONFLICT' })
  await assert.rejects(f.media.reserveImages(ownerId, {
    draftId,
    images: Array.from({ length: 9 }, (_, index) => reservation(`new-${index}`)),
  }), { code: 'BAD_REQUEST' })
  assert.deepEqual(f.memory.inspect(), before)
  const rest = await f.media.reserveImages(ownerId, {
    draftId,
    images: Array.from({ length: 8 }, (_, index) => ({ ...reservation(`new-${index}`), sizeBytes: 20_000_000 })),
  })
  assert.equal(rest.slots.length, 8)
})

it('核验预留对象与封存大小，拒绝 ETag 改变后重放的对象', async () => {
  const f = fixture()
  const slot = await f.stage()
  const staging = slot.formFields.key
  const intent = { draftId, imageId: slot.imageId }
  f.blobs.delete(staging)
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  f.blobs.set(staging, { sizeBytes: 199, etag: 'wrong-size' })
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  f.blobs.set(staging, { sizeBytes: 200, etag: '*' })
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  f.blobs.set(staging, { sizeBytes: 200, etag: '"injected"\n' })
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  assert.equal(f.copies.length, 0)

  f.blobs.set(staging, { sizeBytes: 200, etag: '"before"' })
  f.hooks.beforeCopy = async ({ sourceKey }) => {
    f.blobs.set(sourceKey, { sizeBytes: 200, etag: '"replayed"' })
  }
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  assert.equal(f.copies[0]?.sourceETag, '"before"')
  f.hooks.beforeCopy = undefined
  f.hooks.afterCopy = async ({ destinationKey }) => {
    f.blobs.set(destinationKey, { sizeBytes: 201, etag: 'wrong-copy-size' })
  }
  await assert.rejects(f.media.completeImage(ownerId, intent), { code: 'MEDIA_INVALID' })
  assert.equal(f.memory.inspect().images.get(slot.imageId)?.state, 'reserved')
  assert.deepEqual([...f.memory.inspect().objects.values()].filter(object => object.kind === 'sealed').map(object => object.outcome), ['abandoned', 'abandoned'])

  f.hooks.afterCopy = undefined
  const ready = await f.media.completeImage(ownerId, intent)
  assert.deepEqual(ready, { imageId: intent.imageId, state: 'ready', expiresAtMs: f.now() + mediaLimits.readyMs })
  assert.deepEqual(await f.media.completeImage(ownerId, intent), ready)
  assert.deepEqual(await f.reserve(), { localImageId: slot.localImageId, imageId: slot.imageId, uploaded: true, expiresAtMs: ready.expiresAtMs })
  assert.equal(f.policies.length, 1)
})

it('并发封存写独立键且只认领一份，staging 重放不会改写已封存字节', async () => {
  const f = fixture()
  const slot = await f.stage()
  const entered = latch()
  const resume = latch()
  f.hooks.beforeCopy = async () => {
    if (f.copies.length === 1) {
      entered.release()
      await resume.promise
    }
  }
  const first = f.media.completeImage(ownerId, { draftId, imageId: slot.imageId })
  await entered.promise
  const winner = await f.media.completeImage(ownerId, { draftId, imageId: slot.imageId })
  resume.release()
  assert.deepEqual(await first, winner)
  const [{ destinationKey: loser }, { destinationKey: claimed }] = f.copies
  assert.notEqual(loser, claimed)
  assert.equal(f.memory.inspect().objects.get(loser)?.kind, 'sealed')
  f.blobs.set(slot.formFields.key, { etag: '"new-bytes"', sizeBytes: 200, bytes: 'replayed' })
  assert.equal(f.blobs.get(claimed)?.bytes, 'original bytes')
  assert.ok(!JSON.stringify(winner).includes(claimed))
  f.advance(objectLeaseMs + mediaLimits.orphanGraceMs)
  await f.media.cleanupMedia()
  assert.ok(f.deletions.includes(loser))
  assert.ok(!f.deletions.includes(claimed))
})

it('取消时等待已签表单安全期，迟到封存只可成为孤儿且不能影响替换槽位', async () => {
  const f = fixture()
  const slot = await f.stage()
  const entered = latch()
  const resume = latch()
  f.hooks.afterCopy = async () => {
    entered.release()
    await resume.promise
  }
  const completion = f.media.completeImage(ownerId, { draftId, imageId: slot.imageId })
  await entered.promise
  const cancel = { draftId, imageIds: [slot.imageId] }
  assert.deepEqual(await f.media.cancelImages(ownerId, cancel), { cancelledImageIds: cancel.imageIds })
  assert.deepEqual(await f.media.cancelImages(ownerId, cancel), { cancelledImageIds: cancel.imageIds })
  const next = await f.stage()
  assert.notEqual(slot.imageId, next.imageId)
  resume.release()
  await assert.rejects(completion, { code: 'UPLOAD_EXPIRED' })
  f.advance(mediaLimits.policyMs + uploadSafetyMs - 1)
  await f.media.cleanupMedia()
  assert.equal(f.deletions.length, 0)
  f.advance(1)
  await f.media.cleanupMedia()
  assert.deepEqual(f.deletions, [slot.formFields.key])
  assert.equal((await f.reserve()).imageId, next.imageId)
})

it('签发时遭取消的表单不会回传，过了封存租约的写结果无法认领', async () => {
  const f = fixture()
  const entered = latch()
  const resume = latch()
  f.hooks.beforeSign = async () => {
    entered.release()
    await resume.promise
  }
  const reservation = f.reserve()
  await entered.promise
  const [imageId] = f.memory.inspect().images.keys()
  await f.media.cancelImages(ownerId, { draftId, imageIds: [imageId] })
  resume.release()
  await assert.rejects(reservation, { code: 'UPLOAD_EXPIRED' })

  f.hooks.beforeSign = undefined
  const slot = await f.stage()
  f.hooks.afterCopy = async () => {
    f.advance(objectLeaseMs)
  }
  await assert.rejects(f.media.completeImage(ownerId, { draftId, imageId: slot.imageId }), { code: 'UPLOAD_EXPIRED' })
  assert.equal(f.memory.inspect().images.get(slot.imageId)?.state, 'reserved')
  f.hooks.afterCopy = undefined
  assert.equal((await f.media.completeImage(ownerId, { draftId, imageId: slot.imageId })).state, 'ready')
})
