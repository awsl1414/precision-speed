import type { HubCommunityClient } from '../../src/features/community/hub-r7-client.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCommunityAuthor } from '../../src/features/community-author/hub-read.ts'

// 作者页的附件区块按 `content.attachment` 渲染（`src/community/pages/mine.vue`）。
// 投影层不带上它就是空白：用户看不到自己贴的那条成绩。
const attachment = Object.freeze({ source: 'userShare' as const, downloadBps: 295_426_068, uploadBps: 43_968_050, latencyMs: 10 })

function client(detail: Record<string, unknown>): HubCommunityClient {
  return { myPost: () => ({ result: Promise.resolve({ ok: true, value: detail }) }) } as unknown as HubCommunityClient
}

function published(extra: Record<string, unknown> = {}) {
  return {
    postId: '5a1b0c8e-0000-4000-8000-000000000001',
    title: '标题',
    revision: 1,
    submittedAtMs: 1_796_600_000_000,
    state: 'published',
    category: 'networkExperience',
    body: '正文',
    publishedAtMs: 1_796_600_001_000,
    ...extra,
  }
}

test('作者详情带上附件，页面附件区块能读到值', async () => {
  const author = createHubCommunityAuthor(client(published({ attachment })))
  const post = await author.myPost('5a1b0c8e-0000-4000-8000-000000000001')
  assert.deepEqual(post.attachment, attachment)
})

test('作者详情没有附件时不构造空对象', async () => {
  const author = createHubCommunityAuthor(client(published()))
  const post = await author.myPost('5a1b0c8e-0000-4000-8000-000000000001')
  assert.equal('attachment' in post, false)
})

test('下架详情仍是裁剪投影，不携带附件', async () => {
  const author = createHubCommunityAuthor(client({
    postId: '5a1b0c8e-0000-4000-8000-000000000002',
    title: '标题',
    revision: 2,
    submittedAtMs: 1_796_600_000_000,
    state: 'takenDown',
    attachment,
  }))
  const post = await author.myPost('5a1b0c8e-0000-4000-8000-000000000002')
  assert.equal('attachment' in post, false)
})
