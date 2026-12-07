import type { HubCommunityClient } from '../../src/features/community/hub-r7-client.ts'
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  authorDetail,
  authorSummary,
  page,
  postDetail,
  postSummary,
  publishedSubmission,
  reply,
  replyReceipt,
} from '../../src/features/community/hub-r7-contract.ts'
import { decode } from '../../src/features/community/hub-r7-response.ts'
import { createHubCommunityReads } from '../../src/features/community/hub-read.ts'

// 本文件锁两件事：服务端新增可选字段不能让整页读取失败；已登记字段（含附件快照）仍然严格。
// 线上形状取自生产接口实测：三个分类都返回 200，宽带套餐条目不带 `attachment`。

const time = 1800000000000
const summary = { postId: 'p1', category: 'networkExperience', title: '标题', excerpt: '摘要', nickname: '用户', publishedAtMs: time, replyCount: 0 }
const detail = { ...summary, body: '正文', revision: 1 }
const attachment = { source: 'userShare', downloadBps: 295426068, uploadBps: 43968050, latencyMs: 10 }
const headers = { 'Content-Type': 'application/json', 'X-Request-Id': 'synthetic', 'Cache-Control': 'no-store' }

function response(status: number, body: unknown): HubHttpResponse {
  return { status, headers, body }
}

function reads(items: unknown[], one: unknown = detail) {
  const task = (value: unknown) => ({ result: Promise.resolve({ ok: true as const, value }), cancel: () => {} })
  const client = {
    list: () => task({ items, nextCursor: null, asOfMs: time }),
    post: () => task(one),
    replies: () => task({ items: [], nextCursor: null, asOfMs: time }),
  } as unknown as HubCommunityClient
  return createHubCommunityReads(client)
}

test('列表与详情的附件快照按四个键严格校验，多一个键也判违约', () => {
  assert.equal(postSummary({ ...summary, attachment }), true)
  assert.equal(postDetail({ ...detail, attachment }), true)
  // 三个分类的实测形状：网络体验与全部可能带附件，宽带套餐条目不带。
  assert.equal(postSummary({ ...summary, category: 'broadbandPlan' }), true)
  assert.equal(postSummary({ ...summary, category: 'broadbandPlan', attachment }), true)
  for (const bad of [
    // 少一个读数。
    { source: 'userShare', downloadBps: 1, uploadBps: 2 },
    // 多一个键就是泄露：旧的节点标签不按「多给了一点」放行。
    { source: 'userShare', downloadBps: 1, uploadBps: 2, latencyMs: 3, nodeLabel: '合成节点' },
    // 旧来源 `userShared` 已作废。
    { source: 'userShared', downloadBps: 1, uploadBps: 2, latencyMs: 3 },
    { source: 'userShare', downloadBps: '1', uploadBps: 2, latencyMs: 3 },
    { source: 'userShare', downloadBps: -1, uploadBps: 2, latencyMs: 3 },
    { source: 'userShare', downloadBps: 1.5, uploadBps: 2, latencyMs: 3 },
    { source: 'userShare', downloadBps: 1, uploadBps: 2, latencyMs: Number.NaN },
    null,
    [],
  ]) {
    assert.equal(postSummary({ ...summary, attachment: bad }), false, JSON.stringify(bad))
    assert.equal(postDetail({ ...detail, attachment: bad }), false, JSON.stringify(bad))
  }
  // 0 是合法读数：上传被判 0 与延迟 0（局域网）都不该让整条帖子判违约。
  assert.equal(postSummary({ ...summary, attachment: { source: 'userShare', downloadBps: 0, uploadBps: 0, latencyMs: 0 } }), true)
})

test('服务端给读取与回执加可选字段不再让整页失败，已登记字段仍然严格', () => {
  const evolving = { ...summary, attachment, pinnedAtMs: time, replyCountHidden: true }
  assert.equal(postSummary(evolving), true)
  assert.equal(postDetail({ ...evolving, body: detail.body, revision: 1, summaryOnly: true }), true)
  assert.equal(reply({ replyId: 'r1', nickname: '甲', body: '回复', publishedAtMs: time, reactions: 0 }), true)
  assert.equal(replyReceipt({ reply: { replyId: 'r1', nickname: '甲', body: '回复', publishedAtMs: time, mine: true }, replyCount: 1, moderation: 'auto' }), true)
  assert.equal(publishedSubmission({ postId: 'p1', revision: 1, submittedAtMs: time, state: 'published', publishedAtMs: time, etaMs: 3 }), true)
  assert.equal(page(postSummary)({ items: [evolving], nextCursor: null, asOfMs: time, total: 1 }), true)
  // 已登记字段的类型、取值与必填一律照旧。
  assert.equal(postSummary({ ...evolving, replyCount: -1 }), false)
  assert.equal(postSummary({ ...evolving, title: '' }), false)
  assert.equal(postSummary({ postId: 'p1', category: 'networkExperience' }), false)
  assert.equal(page(postSummary)({ items: [], nextCursor: null, asOfMs: 1.5 }), false)
  // 未知字段不能替代必填字段：换个名字不是补上 `excerpt`。
  assert.equal(postSummary({ ...summary, excerptV2: '摘要', excerpt: undefined }), false)
})

test('未知字段在投影层被丢弃，页面 DTO 只带登记字段', async () => {
  const page = await reads([{ ...summary, attachment, pinnedAtMs: time }]).list()
  const [item] = page.items
  assert.ok(item)
  assert.deepEqual(item.attachment, attachment)
  assert.deepEqual(item.topics, [])
  assert.equal(item.moreTopics, false)
  assert.equal(item.imageCount, 0)
  assert.equal('pinnedAtMs' in item, false, '未登记字段不能进入页面 DTO')
  // 详情走同一份投影，附件照原样带上，页面只在详情渲染。
  assert.deepEqual((await reads([], { ...detail, attachment, pinnedAtMs: time }).post({ postId: 'p1' })).attachment, attachment)
  assert.equal('pinnedAtMs' in (await reads([], { ...detail, pinnedAtMs: time }).post({ postId: 'p1' })), false)
  assert.equal('attachment' in (await reads([], detail).post({ postId: 'p1' })), false, '没有附件时不补造空值')
})

test('错误信封与服务端回执的未知字段不改变判定', () => {
  const rejected = decode(
    response(422, { code: 'content_rejected', message: '合成', details: { issues: [{ field: 'body', reason: 'rejected', note: '新诊断字段' }], traceId: 'synthetic' } }),
    [201],
    postSummary,
    true,
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.ok ? '' : rejected.error.code, 'CONTENT_REJECTED')
  // 错误信封不重建对象，未知字段随 issues 原样透传；页面只读 `field`/`reason`/`index`。
  assert.deepEqual(rejected.ok ? [] : rejected.error.issues, [{ field: 'body', reason: 'rejected', note: '新诊断字段' }])

  const receipt = decode(response(201, { ...detail, attachment, pinnedAtMs: time }), [201], postDetail, true)
  assert.equal(receipt.ok, true)
  // 已登记字段违约仍是协议异常：错误信封里的 `reason` 不在取值集合内。
  const broken = decode(response(422, { code: 'content_rejected', message: '合成', details: { issues: [{ field: 'body', reason: 'unknown_reason' }] } }), [201], postSummary, true)
  assert.equal(broken.ok ? '' : broken.error.code, 'PROTOCOL')
})

test('下架详情仍是严格的五字段投影，作者列表行容忍服务端新增字段', () => {
  const takenDown = { postId: 'p1', title: '标题', submittedAtMs: time, revision: 1, state: 'takenDown' }
  assert.equal(authorDetail(takenDown), true)
  // 下架投影带上正文或附件说明 Hub 裁剪违约，不能当成「多给了一点」。
  assert.equal(authorDetail({ ...takenDown, body: '下架不应返回' }), false)
  assert.equal(authorDetail({ ...takenDown, attachment }), false)
  // 列表行只读登记字段，Hub 加一个可选字段不该让「我的发帖」整页失败。
  assert.equal(authorSummary({ ...takenDown, pinnedAtMs: time }), true)
  assert.equal(authorSummary({ ...takenDown, state: 'unknown' }), false)
})
