import type { CommunityCategory } from '../community/contracts.ts'
import type { createCommunityTopicClient, PublicTopic, TopicPostSummary } from './public-client.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { CommunityReadError } from '../community/index.ts'

type FeedStatus = 'loading' | 'refreshing' | 'ready' | 'loading-more' | 'first-error' | 'more-error' | 'missing'
type Phase = 'loading' | 'refreshing' | 'loading-more'
export type TopicFeedFilter = 'all' | CommunityCategory

export interface TopicFeedState {
  status: FeedStatus
  topic: PublicTopic | null
  items: readonly TopicPostSummary[]
  hasMore: boolean
}

export function filterTopicPosts(items: readonly TopicPostSummary[], filter: TopicFeedFilter): readonly TopicPostSummary[] {
  return filter === 'all' ? items : items.filter(post => post.category === filter)
}

export function createTopicFeed(
  read: ReturnType<typeof createCommunityTopicClient>['topicPosts'],
  onChange: (state: TopicFeedState, error?: unknown) => void,
) {
  let topicId: string | undefined
  let topic: PublicTopic | null = null
  let items: TopicPostSummary[] = []
  let nextCursor: string | null = null
  let asOfMs: number | undefined
  let status: FeedStatus = 'loading'
  let revision = 0
  let disposed = false
  const seenCursors = new Set<string>()

  function publish(nextStatus: FeedStatus, error?: unknown) {
    status = nextStatus
    onChange({ status, topic, items, hasMore: nextCursor !== null }, error)
  }

  function clear() {
    topic = null
    items = []
    nextCursor = null
    asOfMs = undefined
    seenCursors.clear()
  }

  async function load(phase: Phase, cursor?: string): Promise<void> {
    if (disposed || topicId === undefined) {
      return
    }
    const request = ++revision
    publish(phase)
    try {
      const page = await read({ topicId, cursor })
      if (request !== revision) {
        return
      }
      if (cursor !== undefined && (page.asOfMs !== asOfMs || (page.nextCursor !== null && seenCursors.has(page.nextCursor)))) {
        throw new WechatCloudError('invalid-response')
      }

      const merged = cursor === undefined ? [] : items.slice()
      const ids = new Set(merged.map(post => post.postId))
      for (const post of page.items) {
        if (!ids.has(post.postId)) {
          const previous = merged[merged.length - 1]
          if (previous && post.publishedAtMs > previous.publishedAtMs) {
            throw new WechatCloudError('invalid-response')
          }
          ids.add(post.postId)
          merged.push(post)
        }
      }

      if (cursor === undefined) {
        seenCursors.clear()
      }
      topic = page.topic
      items = topic.publicPostCount === 0 ? [] : merged
      asOfMs = page.asOfMs
      nextCursor = topic.publicPostCount === 0 ? null : page.nextCursor
      if (nextCursor !== null) {
        seenCursors.add(nextCursor)
      }
      publish('ready')
    }
    catch (error) {
      if (request !== revision) {
        return
      }
      if (error instanceof CommunityReadError && error.code === 'NOT_FOUND') {
        clear()
        publish('missing')
        return
      }
      if (cursor !== undefined && error instanceof CommunityReadError && error.code === 'CURSOR_INVALID') {
        await load('refreshing')
        return
      }
      publish(cursor === undefined ? 'first-error' : 'more-error', error)
    }
  }

  function open(id?: string) {
    if (disposed) {
      return Promise.resolve()
    }
    revision++
    topicId = id
    clear()
    if (topicId === undefined) {
      publish('missing')
      return Promise.resolve()
    }
    return load('loading')
  }

  function refresh() {
    return status === 'refreshing' || status === 'missing' ? Promise.resolve() : load('refreshing')
  }

  function loadMore() {
    if (nextCursor === null || (status !== 'ready' && status !== 'more-error')) {
      return Promise.resolve()
    }
    return load('loading-more', nextCursor)
  }

  function dispose() {
    disposed = true
    revision++
  }

  return { open, refresh, loadMore, dispose }
}
