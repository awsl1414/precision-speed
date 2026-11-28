import type { TopicPostSummary } from '../../src/features/community-hashtags/public-client.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { createCommunityTopicClient } from '../../src/features/community-hashtags/public-client.ts'
import { createWechatCloudRuntime } from '../../src/platform/wechat/cloud-runtime.ts'
import { cloudHost, failure, postSummary, success } from '../community-client/fixture.ts'

const topic = { topicId: 'slow', name: '晚高峰掉速', publicPostCount: 8 }
const related = { topicId: 'router', name: '路由器摆放' }
const post: TopicPostSummary = {
  ...postSummary(),
  topics: [{ topicId: topic.topicId, name: topic.name }, related],
  moreTopics: 1,
  imageCount: 2,
  coverImageId: 'thumb-1',
  mine: true,
}
const first = { topic, items: [post], asOfMs: 2500, nextCursor: 'next-cursor' }

test('搜索、聚合和身份复用同一云实例，话题查询按公开游客协议发送', async () => {
  const match = { items: [topic, { ...related, publicPostCount: 2 }], exactTopicId: topic.topicId }
  const recent = { items: [topic] }
  const fixture = cloudHost(({ op, input }) => {
    if (op === 'identity.session') {
      return success({ nickname: '网友 0709', expiresAtMs: 4_102_444_800_000, canModerate: false })
    }
    if (op === 'community.topicSearch') {
      return success('query' in input ? match : recent)
    }
    return success(first)
  })
  const runtime = createWechatCloudRuntime(' test-env ', fixture.host)
  const client = createCommunityTopicClient(runtime.call)
  const initialStorageReads = fixture.storageReads.slice()

  assert.deepEqual(await client.topicSearch({ query: '  ' }), recent)
  assert.deepEqual(await client.topicSearch({ query: '#晚高峰掉速', limit: 2 }), match)
  assert.deepEqual(fixture.storageReads, initialStorageReads)
  await runtime.identity.refreshSession()
  assert.deepEqual(await client.topicPosts({ topicId: topic.topicId, cursor: 'cursor', limit: 2 }), first)
  assert.deepEqual(fixture.inits, ['test-env'])
  assert.deepEqual(fixture.calls.filter(call => call.data.op.startsWith('community.')).map(call => call.data), [
    { v: 1, op: 'community.topicSearch', input: {} },
    { v: 1, op: 'community.topicSearch', input: { query: '#晚高峰掉速', limit: 2 } },
    { v: 1, op: 'community.topicPosts', input: { topicId: topic.topicId, cursor: 'cursor', limit: 2 } },
  ])
})

test('未装配时正常失败，保留业务失败和零公开帖话题的区别', async () => {
  const fixture = cloudHost(() => failure('UNAVAILABLE'))
  const unconfigured = createCommunityTopicClient(createWechatCloudRuntime(undefined, fixture.host).call)
  await assert.rejects(unconfigured.topicSearch(), { reason: 'not-configured' })
  await assert.rejects(unconfigured.topicPosts({ topicId: topic.topicId }), { reason: 'not-configured' })
  assert.deepEqual(fixture.calls, [])
  const client = createCommunityTopicClient(createWechatCloudRuntime('test', fixture.host).call)
  await assert.rejects(client.topicPosts({ topicId: topic.topicId }), { code: 'UNAVAILABLE' })

  const empty = { ...first, topic: { ...topic, publicPostCount: 0 }, items: [], nextCursor: null }
  const emptyFixture = cloudHost(() => success(empty))
  const emptyClient = createCommunityTopicClient(createWechatCloudRuntime('test', emptyFixture.host).call)
  assert.deepEqual(await emptyClient.topicPosts({ topicId: topic.topicId }), empty)
})

test('拒绝超出公开查询契约的数据', async () => {
  const invalidSearch = [
    { items: [topic], exactTopicId: 'different' },
    { items: [{ ...topic, publicPostCount: 0 }] },
    { items: [{ ...topic, name: '#晚高峰掉速' }] },
    { items: [topic, topic] },
    { items: Array.from({ length: 21 }, (_, index) => ({ ...topic, topicId: `topic-${index}` })) },
  ]
  const invalidPosts = [
    { ...first, topic: { ...topic, topicId: 'different' } },
    { ...first, items: [{ ...post, ownerId: 'PRIVATE' }] },
    { ...first, items: [{ ...post, mine: false }] },
    { ...first, items: [{ ...post, publishedAtMs: first.asOfMs + 1 }] },
    { ...first, items: [post, { ...post, postId: 'new', publishedAtMs: post.publishedAtMs + 1 }] },
    { ...first, items: [{ ...post, moreTopics: 4 }] },
    { ...first, items: [{ ...post, topics: [related, related] }] },
    { ...first, items: [{ ...post, imageCount: 0 }] },
  ]
  for (const data of invalidSearch) {
    const fixture = cloudHost(() => success(data))
    const client = createCommunityTopicClient(createWechatCloudRuntime('test', fixture.host).call)
    await assert.rejects(client.topicSearch(), { reason: 'invalid-response' })
  }
  for (const data of invalidPosts) {
    const fixture = cloudHost(() => success(data))
    const client = createCommunityTopicClient(createWechatCloudRuntime('test', fixture.host).call)
    await assert.rejects(client.topicPosts({ topicId: topic.topicId }), { reason: 'invalid-response' })
  }
})
