import type { HubHttpRequest } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { communityMediaRoutes, readCancelledImages, readImageGrant, readImageSlots } from '../../src/features/community-media/hub-media-contract.ts'
import { communityMediaAccess, communityMediaRequiresAction } from '../../src/features/community-media/hub-media.ts'
import { authorDetail, postDetail, postSummary } from '../../src/features/community/hub-r7-contract.ts'

const appPath = '/api/v1/apps/precision-speed'
const community = '/precision-speed/community'
const APP_PATH = '/api/v1/apps/precision-speed'
const now = 1000

const summary = {
  postId: 'p1',
  category: 'networkExperience',
  title: '标题',
  excerpt: '摘要',
  nickname: '用户',
  publishedAtMs: 900,
  replyCount: 0,
}

test('社区配图五条路由的凭据级别与动作头由同一处判定', () => {
  const draft = 'draft-1'
  const routes: [HubHttpRequest['method'], string, Readonly<Record<string, unknown>> | undefined, string][] = [
    ['POST', communityMediaRoutes.imageReserve(draft), { images: [{ localImageId: 'a', sizeBytes: 1, mime: 'image/png' }] }, 'member'],
    ['PUT', communityMediaRoutes.imageComplete(draft, 'image-a'), {}, 'member'],
    ['DELETE', communityMediaRoutes.imageCancel(draft, 'image-a'), undefined, 'member'],
    ['POST', communityMediaRoutes.imageGrants('p1'), { imageIds: ['image-a'], variant: 'thumb', view: 'public' }, 'public'],
    ['POST', communityMediaRoutes.imageGrants('p1'), { imageIds: ['image-a'], variant: 'thumb', view: 'mine' }, 'member'],
    ['POST', communityMediaRoutes.imageGrants('p1'), { imageIds: ['image-a'], variant: 'thumb', view: 'report', reportId: 'r1' }, 'member'],
  ]
  for (const [method, path, body, access] of routes) {
    assert.equal(communityMediaAccess({ method, path, query: '', body }), access, `${method} ${path}`)
    // 设计文件把所有 POST（预留、图票）标为必须带动作键；PUT/DELETE 用路径 imageId。
    assert.equal(communityMediaRequiresAction({ method, path }), method === 'POST', path)
  }
  // 契约禁止这些入口带查询参数或多余成员。
  assert.equal(communityMediaAccess({ method: 'POST', path: communityMediaRoutes.imageGrants('p1'), query: 'limit=1', body: { imageIds: ['a'], variant: 'thumb', view: 'public' } }), undefined)
  assert.equal(communityMediaAccess({ method: 'POST', path: communityMediaRoutes.imageReserve(draft), query: '', body: { images: [{ localImageId: 'a', sizeBytes: 1, mime: 'image/png', extra: 1 }] } }), undefined)
  assert.equal(communityMediaAccess({ method: 'PUT', path: communityMediaRoutes.imageComplete(draft, 'image-a'), query: '', body: { notEmpty: 1 } }), undefined)
  assert.equal(communityMediaAccess({ method: 'DELETE', path: communityMediaRoutes.imageCancel(draft, 'image-a'), query: '', body: { imageIds: ['a'] } }), undefined)
  assert.equal(communityMediaAccess({ method: 'GET', path: communityMediaRoutes.imageBytes('image-a', 'thumb'), query: '' }), undefined)
})

test('预留回包按请求顺序对回本地图，已封存槽不带表单', () => {
  const pending = {
    localImageId: 'a',
    imageId: 'image-a',
    expiresAtMs: 2000,
    uploaded: false,
    uploadUrl: '/api/v1/apps/precision-speed/platform/files/u1',
    formFields: { uploadGrant: 'grant-1' },
  }
  const slots = readImageSlots({ slots: [pending] }, [{ localImageId: 'a' }], now, APP_PATH)
  assert.equal(slots.length, 1)
  assert.equal(slots[0]!.imageId, 'image-a')
  assert.deepEqual(readImageSlots({ slots: [{ ...pending, localImageId: 'b' }] }, [{ localImageId: 'a' }], now, APP_PATH), [])
  assert.deepEqual(readImageSlots({ slots: [{ ...pending, expiresAtMs: now }] }, [{ localImageId: 'a' }], now, APP_PATH), [])
  // 已封存的槽只复用，不允许再签表单。
  assert.deepEqual(readImageSlots({ slots: [{ ...pending, uploaded: true }] }, [{ localImageId: 'a' }], now, APP_PATH), [])
  assert.equal(readImageSlots({ slots: [{ ...pending, uploaded: true, formFields: undefined, uploadUrl: undefined }] }, [{ localImageId: 'a' }], now, APP_PATH).length, 1)
})

test('取消回包只能是被请求集合的子集，图票地址必须是应用根下的规范字节路径', () => {
  assert.deepEqual(readCancelledImages({ cancelledImageIds: ['a'] }, ['a', 'b']), ['a'])
  // 不在请求集合里、重复或形状不符都不是账目清单。
  assert.equal(readCancelledImages({ cancelledImageIds: ['c'] }, ['a']), undefined)
  assert.equal(readCancelledImages({ cancelledImageIds: ['a', 'a'] }, ['a']), undefined)
  assert.equal(readCancelledImages({ cancelledImageIds: ['a'], extra: 1 }, ['a']), undefined)

  const url = `${appPath}${community}${communityMediaRoutes.imageBytes('image-a', 'thumb')}`
  const grant = { token: 'ticket', expiresAtMs: now + 300_000, images: [{ imageId: 'image-a', url }] }
  assert.deepEqual(readImageGrant(grant, { appPath, imageIds: ['image-a'], variant: 'thumb' }, now), grant)
  for (const bad of [
    { ...grant, expiresAtMs: now },
    { ...grant, images: [] },
    { ...grant, images: [{ imageId: 'image-a', url: url.replace('/thumb', '/full') }] },
    { ...grant, images: [{ imageId: 'image-b', url }] },
    { ...grant, images: [{ imageId: 'image-a', url: `${url}?x=1` }] },
    { ...grant, extra: true },
  ]) {
    assert.equal(readImageGrant(bad, { appPath, imageIds: ['image-a'], variant: 'thumb' }, now), undefined)
  }
})

test('状态投影接受 pending；有图数量必须带首图，公开详情带有序 imageIds', () => {
  // 纯文字帖不出现 pending；配图待审帖的 wire 状态是 pending。
  assert.equal(postSummary({ ...summary, imageCount: 0 }), true)
  assert.equal(postSummary({ ...summary, imageCount: 1 }), false)
  assert.equal(postSummary({ ...summary, imageCount: 1, coverImageId: 'image-a' }), true)
  assert.equal(postDetail({ ...summary, body: '正文', revision: 1, imageIds: ['image-a', 'image-b'] }), true)
  // 重复图片 ID 与超量都不能当正常投影。
  assert.equal(postDetail({ ...summary, body: '正文', revision: 1, imageIds: ['image-a', 'image-a'] }), false)

  const base = { postId: 'p1', title: '标题', submittedAtMs: 900, revision: 1, category: 'networkExperience', body: '正文' }
  // 待审与失败版给该版有序 imageIds。
  assert.equal(authorDetail({ ...base, state: 'pending', imageIds: [] }), true)
  assert.equal(authorDetail({ ...base, state: 'pending' }), false)
  assert.equal(authorDetail({ ...base, state: 'rejected', imageIds: ['image-a'], issues: [{ field: 'imageIds', reason: 'rejected', index: 0 }] }), true)
  // 公开版不再回图片（不成为第二份发布资格缓存）；下架版仍只有五字段摘要。
  assert.equal(authorDetail({ ...base, state: 'published', publishedAtMs: 900 }), true)
  assert.equal(authorDetail({ ...base, state: 'published', publishedAtMs: 900, imageIds: [] }), false)
  assert.equal(authorDetail({ postId: 'p1', title: '标题', submittedAtMs: 900, revision: 1, state: 'takenDown' }), true)
})
