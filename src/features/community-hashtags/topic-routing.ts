import type { ExistingTopicSelection } from './draft-topics.ts'
import type { createCommunityTopicClient } from './public-client.ts'
import { isTopicId } from '../community/index.ts'

export function topicIdFromRoute(options?: { topicId?: unknown }): string | undefined {
  return isTopicId(options?.topicId) ? options.topicId : undefined
}

export function topicPageTarget(topicId: string) {
  return { path: 'pages/community/topic', query: { topicId } } as const
}

export function topicComposeTarget(topicId: string) {
  return { path: 'pages/community/compose', query: { topicId } } as const
}

export function createTopicComposePrefill(read: ReturnType<typeof createCommunityTopicClient>['topicPosts']) {
  let pending: ExistingTopicSelection | undefined

  function offer({ topicId, name }: ExistingTopicSelection) {
    const selection = { topicId, name }
    pending = selection
    return () => {
      if (pending === selection) {
        pending = undefined
      }
    }
  }

  async function resolve(options?: { topicId?: unknown }): Promise<ExistingTopicSelection | undefined> {
    const selected = pending
    pending = undefined
    const topicId = topicIdFromRoute(options)
    if (topicId === undefined) {
      return undefined
    }
    if (selected?.topicId === topicId) {
      return selected
    }
    const { topic } = await read({ topicId, limit: 1 })
    return { topicId: topic.topicId, name: topic.name }
  }

  return { offer, resolve }
}
