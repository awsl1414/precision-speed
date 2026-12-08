import type { Category } from '../community/hub-r7-contract.ts'
import type { CommunityFailure } from '../community/hub-r7-response.ts'
import type { HubTopicCursor, HubTopicPostsQuery, HubTopicReadTask } from './hub-topic-client.ts'
import type { HubTopicPost, TopicCount } from './hub-topic-contract.ts'

type FeedStatus = 'loading' | 'refreshing' | 'ready' | 'loading-more' | 'first-error' | 'more-error' | 'missing'
type Phase = 'loading' | 'refreshing' | 'loading-more'
export type TopicFeedFilter = 'all' | Category

export interface TopicFeedState {
  status: FeedStatus
  topic: TopicCount | null
  items: readonly HubTopicPost[]
  hasMore: boolean
}

interface TopicFeedSource {
  read: (topicId: string, query: HubTopicPostsQuery) => HubTopicReadTask
  onSessionChange: (listener: () => void) => () => void
}

export function filterTopicPosts(items: readonly HubTopicPost[], filter: TopicFeedFilter): readonly HubTopicPost[] {
  return filter === 'all' ? items : items.filter(post => post.category === filter)
}

export function createTopicFeed(
  source: TopicFeedSource,
  onChange: (state: TopicFeedState, code?: CommunityFailure['code']) => void,
) {
  let topicId: string | undefined
  let topic: TopicCount | null = null
  let items: HubTopicPost[] = []
  let nextCursor: HubTopicCursor | null = null
  let status: FeedStatus = 'loading'
  let revision = 0
  let sessionRevision = 0
  let disposed = false
  let pending: HubTopicReadTask | undefined

  function publish(nextStatus: FeedStatus, code?: CommunityFailure['code']) {
    status = nextStatus
    onChange({ status, topic, items, hasMore: nextCursor !== null }, code)
  }

  function clear() {
    topic = null
    items = []
    nextCursor = null
  }

  const unsubscribe = source.onSessionChange(() => {
    sessionRevision++
    clear()
    if (topicId !== undefined && !disposed) {
      publish('first-error', 'SESSION_CHANGED')
    }
  })

  function stop() {
    revision++
    pending?.cancel()
    pending = undefined
  }

  function failRead(code: CommunityFailure['code'], cursor?: HubTopicCursor, status?: number) {
    if (code === 'NOT_FOUND') {
      clear()
      publish('missing', code)
    }
    else if (code === 'AUTH_REQUIRED' || code === 'SESSION_CHANGED' || (code === 'UNAVAILABLE' && status === undefined)) {
      clear()
      publish('first-error', code)
    }
    else {
      publish(cursor === undefined ? 'first-error' : 'more-error', code)
    }
  }

  async function load(phase: Phase, cursor?: HubTopicCursor): Promise<void> {
    if (disposed || topicId === undefined) {
      return
    }
    stop()
    const request = revision
    const session = sessionRevision
    publish(phase)
    const task = source.read(topicId, cursor === undefined ? {} : { cursor })
    pending = task
    const result = await task.result
    if (request !== revision) {
      return
    }
    pending = undefined
    if (session !== sessionRevision) {
      // 原请求的挑战在同代终止通知前结算，清页后仍需保留它的错误归因。
      if (session + 1 === sessionRevision && !result.ok && task.terminated?.(result)) {
        publish('first-error', result.error.code)
      }
      return
    }
    if (!result.ok) {
      if (result.error.code === 'CURSOR_INVALID' && cursor !== undefined) {
        clear()
        await load('refreshing')
      }
      else {
        failRead(result.error.code, cursor, result.error.status)
      }
      return
    }
    const page = result.value
    const merged = cursor === undefined ? [] : items.slice()
    const ids = new Set(merged.map(post => post.postId))
    for (const post of page.items) {
      if (!ids.has(post.postId)) {
        const previous = merged[merged.length - 1]
        if (post.publishedAtMs > page.asOfMs || (previous && post.publishedAtMs > previous.publishedAtMs)) {
          failRead('PROTOCOL', cursor)
          return
        }
        ids.add(post.postId)
        merged.push(post)
      }
    }
    topic = page.topic
    items = page.topic.publicPostCount === 0 ? [] : merged
    nextCursor = page.nextCursor
    publish('ready')
  }

  function open(id?: string) {
    stop()
    topicId = id
    clear()
    if (id === undefined) {
      publish('missing')
      return Promise.resolve()
    }
    return load('loading')
  }

  function refresh() {
    return status === 'refreshing' || status === 'missing' ? Promise.resolve() : load('refreshing')
  }

  function loadMore() {
    return nextCursor !== null && (status === 'ready' || status === 'more-error')
      ? load('loading-more', nextCursor)
      : Promise.resolve()
  }

  function dispose() {
    disposed = true
    stop()
    unsubscribe()
  }

  return { open, refresh, loadMore, dispose }
}
