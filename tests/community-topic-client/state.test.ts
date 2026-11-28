import type { TopicPostInput, TopicPostPage, TopicSearchInput, TopicSearchResult } from '../../src/features/community-hashtags/public-client.ts'
import type { TopicFeedState } from '../../src/features/community-hashtags/topic-feed.ts'
import type { TopicSearchState } from '../../src/features/community-hashtags/topic-search.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { prefillDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createTopicFeed, filterTopicPosts } from '../../src/features/community-hashtags/topic-feed.ts'
import { createTopicComposePrefill, topicComposeTarget, topicIdFromRoute, topicPageTarget } from '../../src/features/community-hashtags/topic-routing.ts'
import { createTopicSearch } from '../../src/features/community-hashtags/topic-search.ts'
import { CommunityReadError } from '../../src/features/community/index.ts'
import { postSummary } from '../community-client/fixture.ts'

const topic = { topicId: 'slow', name: '晚高峰掉速', publicPostCount: 8 }
const network = postSummary('network', { publishedAtMs: 1800 })
const broadband = postSummary('broadband', { category: 'broadbandPlan', publishedAtMs: 1600 })
const late = postSummary('late', { publishedAtMs: 1900 })
const first: TopicPostPage = { topic, items: [network], nextCursor: 'after-network', asOfMs: 2000 }
const second: TopicPostPage = { ...first, items: [network, broadband], nextCursor: null }

function deferred<Value>() {
  return Promise.withResolvers<Value>()
}

function feedFixture() {
  const calls: TopicPostInput[] = []
  const requests: ReturnType<typeof deferred<TopicPostPage>>[] = []
  const states: TopicFeedState[] = []
  const feed = createTopicFeed((input) => {
    calls.push(input)
    const request = deferred<TopicPostPage>()
    requests.push(request)
    return request.promise
  }, state => states.push(state))
  return { feed, calls, requests, state: () => states.at(-1) }
}

test('分类筛选共享公开总数和游标，分页保持公开时间顺序并去重', async () => {
  const f = feedFixture()
  const loading = f.feed.open(topic.topicId)
  f.requests[0].resolve(first)
  await loading
  assert.deepEqual(filterTopicPosts(f.state()!.items, 'broadbandPlan'), [])
  assert.equal(f.state()!.hasMore, true)

  const emptyPage = f.feed.loadMore()
  f.requests[1].resolve({ ...first, items: [], nextCursor: 'after-hidden' })
  await emptyPage
  assert.equal(f.state()!.hasMore, true)
  const more = f.feed.loadMore()
  await f.feed.loadMore()
  f.requests[2].resolve(second)
  await more

  assert.deepEqual(f.calls, [
    { topicId: topic.topicId, cursor: undefined },
    { topicId: topic.topicId, cursor: 'after-network' },
    { topicId: topic.topicId, cursor: 'after-hidden' },
  ])
  assert.deepEqual(filterTopicPosts(f.state()!.items, 'all'), [network, broadband])
  assert.deepEqual(filterTopicPosts(f.state()!.items, 'broadbandPlan'), [broadband])
  assert.equal(f.state()!.topic?.publicPostCount, 8)
  assert.equal(f.state()!.hasMore, false)
})

test('忽略旧页与卸载后返回，刷新可替换快照和公开计数', async () => {
  const f = feedFixture()
  const loading = f.feed.open(topic.topicId)
  const refresh = f.feed.refresh()
  f.requests[1].resolve({ ...first, items: [late, network], asOfMs: 3000 })
  await refresh
  f.requests[0].reject(new CommunityReadError('NOT_FOUND'))
  await loading
  assert.deepEqual(f.state()!.items, [late, network])

  const more = f.feed.loadMore()
  const refreshAgain = f.feed.refresh()
  f.requests[3].resolve({ ...first, topic: { ...topic, publicPostCount: 0 }, items: [], nextCursor: null })
  await refreshAgain
  f.requests[2].resolve(second)
  await more
  assert.deepEqual(f.state(), { status: 'ready', topic: { ...topic, publicPostCount: 0 }, items: [], hasMore: false })

  const pending = f.feed.refresh()
  f.feed.dispose()
  const previous = f.state()
  f.requests[4].resolve(first)
  await pending
  assert.equal(f.state(), previous)
})

test('同游标、时间锚点不符和倒序异常均保留已加载内容并可重试', async () => {
  const f = feedFixture()
  const loading = f.feed.open(topic.topicId)
  f.requests[0].resolve(first)
  await loading

  for (const invalid of [first, { ...second, asOfMs: 3000 }, { ...second, items: [late] }]) {
    const more = f.feed.loadMore()
    f.requests.at(-1)!.resolve(invalid)
    await more
    assert.equal(f.state()!.status, 'more-error')
    assert.deepEqual(f.state()!.items, [network])
    assert.equal(f.state()!.hasMore, true)
    assert.equal(f.calls.at(-1)?.cursor, 'after-network')
  }
  const more = f.feed.loadMore()
  f.requests.at(-1)!.resolve(second)
  await more
  assert.deepEqual(f.state()!.items, [network, broadband])
})

test('过期游标从首屏恢复，初次加载失败可以重新发起', async () => {
  const f = feedFixture()
  await f.feed.open()
  assert.equal(f.state()!.status, 'missing')
  assert.deepEqual(f.calls, [])
  const loading = f.feed.open(topic.topicId)
  f.requests[0].reject(new CommunityReadError('UNAVAILABLE'))
  await loading
  assert.equal(f.state()!.status, 'first-error')
  const retry = f.feed.refresh()
  f.requests[1].resolve(first)
  await retry
  const more = f.feed.loadMore()
  f.requests[2].reject(new CommunityReadError('CURSOR_INVALID'))
  await Promise.resolve()
  assert.equal(f.state()!.status, 'refreshing')
  assert.equal(f.calls[3].cursor, undefined)
  f.requests[3].resolve({ ...second, items: [late], asOfMs: 3100 })
  await more
  assert.deepEqual(f.state()!.items, [late])
})

test('选择器关闭或查询改变后丢弃旧响应，重试使用最后一个查询', async () => {
  const calls: TopicSearchInput[] = []
  const requests: ReturnType<typeof deferred<TopicSearchResult>>[] = []
  const states: TopicSearchState[] = []
  const search = createTopicSearch((input) => {
    calls.push(input)
    const request = deferred<TopicSearchResult>()
    requests.push(request)
    return request.promise
  }, state => states.push(state))

  const old = search.search()
  const current = search.search('晚高峰')
  requests[1].reject(new CommunityReadError('UNAVAILABLE'))
  await current
  requests[0].resolve({ items: [topic] })
  await old
  assert.equal(states.at(-1)?.status, 'error')
  const retry = search.retry()
  assert.deepEqual(calls[2], { query: '晚高峰' })
  search.clear()
  requests[2].resolve({ items: [topic] })
  await retry
  assert.deepEqual(states.at(-1), { status: 'idle' })
})

test('预填路由只带 ID，导航失败可撤回交接，从话题页进入时只消费一次', async () => {
  const calls: TopicPostInput[] = []
  const prefill = createTopicComposePrefill(async (input) => {
    calls.push(input)
    return { ...first, topic: { ...topic, topicId: input.topicId } }
  })
  const { topicId, name } = topic
  const expected = { topicId, name }
  assert.deepEqual(topicPageTarget(topicId), { path: 'pages/community/topic', query: { topicId } })
  assert.deepEqual(topicComposeTarget(topicId), { path: 'pages/community/compose', query: { topicId } })
  assert.equal(topicIdFromRoute({ topicId: '  ' }), undefined)

  const clear = prefill.offer(topic)
  const result = await prefill.resolve({ topicId })
  assert.deepEqual(result, expected)
  assert.equal(prefillDraftTopic([], result!).topics[0].topicId, topicId)
  assert.deepEqual(calls, [])
  prefill.offer(topic)
  clear()
  assert.deepEqual(await prefill.resolve({ topicId }), expected)
  assert.deepEqual(calls, [])
  const clearFailed = prefill.offer(topic)
  clearFailed()
  assert.deepEqual(await prefill.resolve({ topicId: 'deep-link' }), { topicId: 'deep-link', name })
  assert.deepEqual(await prefill.resolve({ topicId }), expected)
  assert.deepEqual(calls, [{ topicId: 'deep-link', limit: 1 }, { topicId, limit: 1 }])
  assert.equal(await prefill.resolve(), undefined)
})
