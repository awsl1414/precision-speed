import type { HubTopicCursor } from '../../src/features/community-hashtags/hub-topic-client.ts'
import type { HubTopicPost } from '../../src/features/community-hashtags/hub-topic-contract.ts'
import type { TopicFeedState } from '../../src/features/community-hashtags/topic-feed.ts'
import type { ReplyItem } from '../../src/features/community/index.ts'
import type { CommunityPageState } from '../../src/features/community/pager.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { getAdvertisingPlacement } from '../../src/features/advertising/index.ts'
import { createInlineAdHost } from '../../src/features/advertising/ui/inline-ad-host.ts'
import { withInlineAdAnchor } from '../../src/features/advertising/ui/inline-ad-list.ts'
import { createTopicFeed, filterTopicPosts } from '../../src/features/community-hashtags/topic-feed.ts'
import { ok } from '../../src/features/community/hub-r7-response.ts'
import { createCommunityPager } from '../../src/features/community/pager.ts'
import { createRankingPageState } from '../../src/features/ranking/index.ts'
import { page, reply } from '../community-client/fixture.ts'
import { catalog, item, NOW, page as rankingPage, RECORD_ID, SECOND_ID, setupClient } from '../ranking-client/fixture.ts'

test('排行分页去重并剔除无效成绩，第三条公开成绩变化时沿用同一锚点', async () => {
  const cloud = setupClient()
  const ranking = createRankingPageState({
    client: cloud.client,
    history: { list: () => ({ status: 'ready', value: [] }) },
    catalog,
  })
  const third = item('c'.repeat(64), NOW - 1_500)
  const fourth = item('d'.repeat(64), NOW - 2_000)
  const first = item(RECORD_ID, NOW - 500)
  const second = item(SECOND_ID, NOW - 1_000)
  const { count } = getAdvertisingPlacement('ranking')
  const entries = () => withInlineAdAnchor(ranking.getSnapshot().list.items, score => score.recordId, count)

  const initial = ranking.refreshList()
  cloud.take().succeed(rankingPage([first, second], { nextCursor: 'second-page' }))
  await initial
  const waiting = entries()
  assert.deepEqual(waiting.map(entry => entry.item?.recordId), [first.recordId, second.recordId, undefined])
  const anchor = waiting[2]

  const more = ranking.loadMore()
  cloud.take().succeed(rankingPage([second, third, fourth]))
  await more
  const paged = entries()
  assert.deepEqual(paged.map(entry => entry.item?.recordId), [first.recordId, second.recordId, third.recordId, undefined, fourth.recordId])
  assert.equal(paged[3], anchor)
  assert.equal(paged[1].key, waiting[1].key)

  const refreshed = ranking.refreshList()
  cloud.take().succeed(rankingPage([second, third, fourth]))
  await refreshed
  const replaced = entries()
  assert.deepEqual(replaced.map(entry => entry.item?.recordId), [second.recordId, third.recordId, fourth.recordId, undefined])
  assert.equal(replaced[3], anchor)
})

test('话题以分类筛选后的已加载帖子计数，刷新后可复用分页达标时的素材', async () => {
  const topic = { topicId: 'slow', name: '晚高峰掉速', publicPostCount: 12 }
  const first: HubTopicPost = { postId: 'first', category: 'networkExperience', title: '标题', excerpt: '摘要', nickname: '用户', publishedAtMs: 1800, replyCount: 0, topics: [], remainingTopicCount: 0 }
  const second = { ...first, postId: 'second', publishedAtMs: 1700 }
  const otherCategory: HubTopicPost = { ...first, postId: 'other', category: 'broadbandPlan', publishedAtMs: 1600 }
  const otherOlder = { ...otherCategory, postId: 'other-older', publishedAtMs: 1500 }
  const third = { ...first, postId: 'third', publishedAtMs: 1400 }
  let state: TopicFeedState = { status: 'loading', topic: null, items: [], hasMore: false }
  let head = { topic, items: [first, second, otherCategory], asOfMs: 2000, nextCursor: {} as HubTopicCursor | null }
  const feed = createTopicFeed({
    read: (_, { cursor }) => ({
      result: Promise.resolve(ok(cursor ? { ...head, items: [otherCategory, otherOlder, third], nextCursor: null } : head)),
      cancel() {},
    }),
    onSessionChange: () => () => {},
  }, next => state = next)
  const { count } = getAdvertisingPlacement('topic')
  const host = createInlineAdHost('topic')
  const near = { anchorTop: 280, height: 600 }
  const hidden = { requestId: null, visible: false }
  const shown = { requestId: 1, visible: true }

  function measure() {
    const posts = filterTopicPosts(state.items, 'networkExperience')
    host.updateContext({
      contentReady: state.status === 'ready',
      operationActive: false,
      speedTestActive: false,
      validItemCount: posts.length,
    })
    return {
      view: host.measure(near, 'fixture-unit'),
      order: withInlineAdAnchor(posts, post => post.postId, count).map(entry => entry.item?.postId ?? 'ad'),
    }
  }

  await feed.open(topic.topicId)
  assert.deepEqual(measure(), { view: hidden, order: ['first', 'second', 'ad'] })
  await feed.loadMore()
  assert.deepEqual(measure(), { view: { requestId: 1, visible: false }, order: ['first', 'second', 'third', 'ad'] })
  host.handlePlatformEvent('loaded', 1)
  assert.deepEqual(measure().view, shown)

  const refresh = feed.refresh()
  assert.deepEqual(measure().view, { requestId: 1, visible: false })
  await refresh
  assert.deepEqual(measure(), { view: { requestId: 1, visible: false }, order: ['first', 'second', 'ad'] })
  head = { ...head, items: [first, second, third], nextCursor: null }
  await feed.refresh()
  assert.deepEqual(measure(), { view: shown, order: ['first', 'second', 'third', 'ad'] })
})

test('公开回复分页不重复计数，只有加载到第二条有效回复时才可请求广告', async () => {
  const second = { ...reply, replyId: 'reply-2' }
  const third = { ...reply, replyId: 'reply-3' }
  const { count } = getAdvertisingPlacement('publicPost')
  const host = createInlineAdHost('publicPost')
  const near = { anchorTop: 400, height: 600 }
  let state: CommunityPageState<ReplyItem> = { status: 'loading', items: [], hasMore: false }
  let head = page<ReplyItem>([], 'first-reply')
  const pager = createCommunityPager(async cursor => cursor === 'first-reply'
    ? page([reply], 'second-reply')
    : cursor === 'second-reply' ? page([reply, second, third]) : head, entry => entry.replyId, next => state = next)

  function measure(hasPendingImageRetry = false, operationActive = false) {
    host.updateContext({
      contentReady: state.status === 'ready',
      operationActive,
      speedTestActive: false,
      validItemCount: state.items.length,
      hasPendingImageRetry,
    })
    return host.measure(near, 'fixture-unit')
  }

  await pager.reset()
  assert.equal(measure().requestId, null)
  await pager.loadMore()
  assert.equal(measure().requestId, null)
  await pager.loadMore()
  const entries = withInlineAdAnchor(state.items, entry => entry.replyId, count)
  assert.deepEqual(entries.map(entry => entry.item?.replyId ?? 'ad'), ['reply-1', 'reply-2', 'ad', 'reply-3'])
  assert.deepEqual(withInlineAdAnchor(state.items, entry => entry.replyId).map(entry => entry.key), ['item:reply-1', 'item:reply-2', 'item:reply-3'])
  assert.equal(measure(true).requestId, null)
  assert.equal(measure(false, true).requestId, null)
  assert.equal(measure().requestId, 1)
  host.handlePlatformEvent('loaded', 1)
  assert.deepEqual(measure(), { requestId: 1, visible: true })
  assert.deepEqual(measure(false, true), { requestId: 1, visible: false })
  head = page([])
  await pager.refresh()
  assert.deepEqual(measure(), { requestId: 1, visible: false })
})
