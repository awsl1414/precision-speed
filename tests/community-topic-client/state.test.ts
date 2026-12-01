import type { HubTopicCursor, HubTopicPage, HubTopicPostsQuery, HubTopicSearchQuery } from '../../src/features/community-hashtags/hub-topic-client.ts'
import type { HubTopicPost, HubTopicSearchResult } from '../../src/features/community-hashtags/hub-topic-contract.ts'
import type { TopicFeedState } from '../../src/features/community-hashtags/topic-feed.ts'
import type { TopicSearchState } from '../../src/features/community-hashtags/topic-search.ts'
import type { CommunityResult } from '../../src/features/community/hub-r7-response.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { createTopicFeed, filterTopicPosts } from '../../src/features/community-hashtags/topic-feed.ts'
import { topicComposeTarget, topicIdFromRoute, topicPageTarget } from '../../src/features/community-hashtags/topic-routing.ts'
import { createTopicSearch } from '../../src/features/community-hashtags/topic-search.ts'
import { fail, ok } from '../../src/features/community/hub-r7-response.ts'

const topic = { topicId: 'slow', name: '晚高峰掉速', publicPostCount: 8 }
const network: HubTopicPost = { postId: 'network', category: 'networkExperience', title: '标题', excerpt: '预览', nickname: '用户', publishedAtMs: 1800, replyCount: 0, topics: [], remainingTopicCount: 0 }
const broadband: HubTopicPost = { ...network, postId: 'broadband', category: 'broadbandPlan', publishedAtMs: 1600 }
const late = { ...network, postId: 'late', publishedAtMs: 1900 }
const headCursor = {} as HubTopicCursor
const emptyCursor = {} as HubTopicCursor
const first: HubTopicPage = { topic, items: [network], nextCursor: headCursor, asOfMs: 2000 }
const second: HubTopicPage = { ...first, items: [network, broadband], nextCursor: null }

function deferred<T>() {
  const { promise: result, resolve } = Promise.withResolvers<CommunityResult<T>>()
  const request = { cancelled: 0, resolve }
  return {
    request,
    result,
    cancel() {
      request.cancelled++
    },
  }
}

function feedFixture() {
  const calls: { topicId: string, query: HubTopicPostsQuery }[] = []
  const requests: ReturnType<typeof deferred<HubTopicPage>>['request'][] = []
  const states: { view: TopicFeedState, code?: string | undefined }[] = []
  const listeners = new Set<() => void>()
  const feed = createTopicFeed({
    read(topicId, query) {
      calls.push({ topicId, query })
      const task = deferred<HubTopicPage>()
      requests.push(task.request)
      return { ...task, terminated: (result: CommunityResult<HubTopicPage>) => !result.ok && (result.error.code === 'AUTH_REQUIRED' || result.error.code === 'PROTOCOL') }
    },
    onSessionChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }, (view, code) => states.push({ view, code }))
  return { feed, calls, requests, state: () => states.at(-1)!.view, error: () => states.at(-1)!.code, change: () => listeners.forEach(listener => listener()) }
}

test('分类筛选共享公开总数和游标，空页后继续并去重', async () => {
  const f = feedFixture()
  const loading = f.feed.open(topic.topicId)
  f.requests[0].resolve(ok(first))
  await loading
  assert.deepEqual(filterTopicPosts(f.state().items, 'broadbandPlan'), [])
  assert.equal(f.state().hasMore, true)
  const emptyPage = f.feed.loadMore()
  f.requests[1].resolve(ok({ ...first, items: [], nextCursor: emptyCursor }))
  await emptyPage
  assert.equal(f.state().hasMore, true)
  const more = f.feed.loadMore()
  await f.feed.loadMore()
  f.requests[2].resolve(ok(second))
  await more
  assert.deepEqual(f.calls, [
    { topicId: topic.topicId, query: {} },
    { topicId: topic.topicId, query: { cursor: headCursor } },
    { topicId: topic.topicId, query: { cursor: emptyCursor } },
  ])
  assert.deepEqual(filterTopicPosts(f.state().items, 'all'), [network, broadband])
  assert.deepEqual(filterTopicPosts(f.state().items, 'broadbandPlan'), [broadband])
  assert.equal(f.state().topic?.publicPostCount, 8)
  assert.equal(f.state().hasMore, false)
})

test('刷新及卸载取消旧请求，会话终止清旧页并保留原挑战归因', async () => {
  for (const code of ['AUTH_REQUIRED', 'PROTOCOL'] as const) {
    const f = feedFixture()
    const old = f.feed.open(topic.topicId)
    const refresh = f.feed.refresh()
    assert.equal(f.requests[0].cancelled, 1)
    f.requests[1].resolve(ok(first))
    await refresh
    f.requests[0].resolve(fail('NOT_FOUND'))
    await old
    assert.deepEqual(f.state().items, [network])
    const more = f.feed.loadMore()
    f.requests[2].resolve(fail(code))
    f.change()
    assert.deepEqual(f.state(), { status: 'first-error', topic: null, items: [], hasMore: false })
    await more
    assert.equal(f.error(), code)
    const pending = f.feed.refresh()
    f.feed.dispose()
    assert.equal(f.requests[3].cancelled, 1)
    const previous = f.state()
    f.requests[3].resolve(ok(first))
    await pending
    assert.equal(f.state(), previous)
  }
})

test('协议失败保留已加载内容，过期游标只从首屏恢复', async () => {
  const f = feedFixture()
  await f.feed.open()
  assert.equal(f.state().status, 'missing')
  assert.deepEqual(f.calls, [])
  const loading = f.feed.open(topic.topicId)
  f.requests[0].resolve(fail('UNAVAILABLE', { status: 503 }))
  await loading
  assert.equal(f.state().status, 'first-error')
  const retry = f.feed.refresh()
  f.requests[1].resolve(ok(first))
  await retry
  for (const invalid of [fail('PROTOCOL'), ok({ ...second, items: [late] })]) {
    const more = f.feed.loadMore()
    f.requests.at(-1)!.resolve(invalid)
    await more
    assert.equal(f.state().status, 'more-error')
    assert.deepEqual(f.state().items, [network])
    assert.equal(f.state().hasMore, true)
    assert.equal(f.calls.at(-1)?.query.cursor, headCursor)
  }
  const more = f.feed.loadMore()
  f.requests.at(-1)!.resolve(fail('CURSOR_INVALID'))
  await Promise.resolve()
  assert.equal(f.state().status, 'refreshing')
  assert.deepEqual(f.calls.at(-1)?.query, {})
  const zero = { ...topic, publicPostCount: 0 }
  f.requests.at(-1)!.resolve(ok({ ...second, topic: zero, items: [] }))
  await more
  assert.deepEqual(f.state(), { status: 'ready', topic: zero, items: [], hasMore: false })
})

test('选择器关闭或查询改变后取消旧响应，重试使用最后一个查询', async () => {
  const calls: HubTopicSearchQuery[] = []
  const requests: ReturnType<typeof deferred<HubTopicSearchResult>>['request'][] = []
  const states: TopicSearchState[] = []
  const search = createTopicSearch((input) => {
    calls.push(input)
    const task = deferred<HubTopicSearchResult>()
    requests.push(task.request)
    return task
  }, state => states.push(state))
  const old = search.search()
  const current = search.search('晚高峰')
  assert.equal(requests[0].cancelled, 1)
  requests[1].resolve(fail('UNAVAILABLE'))
  await current
  requests[0].resolve(ok({ items: [topic] }))
  await old
  assert.equal(states.at(-1)?.status, 'error')
  const retry = search.retry()
  assert.deepEqual(calls[2], { query: '晚高峰' })
  search.clear()
  assert.equal(requests[2].cancelled, 1)
  requests[2].resolve(ok({ items: [topic] }))
  await retry
  assert.deepEqual(states.at(-1), { status: 'idle' })
})

test('话题和预填导航只带 ID，不从路由解析名称', () => {
  const { topicId } = topic
  assert.deepEqual(topicPageTarget(topicId), { path: 'pages/community/topic', query: { topicId } })
  assert.deepEqual(topicComposeTarget(topicId), { path: 'pages/community/compose', query: { topicId } })
  assert.equal(topicIdFromRoute({ topicId: '  ' }), undefined)
  assert.equal(topicIdFromRoute({ topicId }), topicId)
})
