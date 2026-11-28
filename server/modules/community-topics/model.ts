import type { PublicTopic, TopicReference } from '../../../shared/cloud/topics.ts'
import type { PostRecord } from '../community/contracts.ts'
import type { TopicRecord } from './ports.ts'
import { createHash } from 'node:crypto'
import { CommunityError } from '../community/contracts.ts'

const topicIdPattern = /^[a-f0-9]{64}$/

function hash(...parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function topicIdFor(normalizedName: string): string {
  return hash('community.topic', normalizedName)
}

export function topicLinkIdFor(topicId: string, postId: string): string {
  return hash('community.topicLink', topicId, postId)
}

export function isTopicId(input: unknown): input is string {
  return typeof input === 'string' && input.length === 64 && topicIdPattern.test(input)
}

export function topicReference({ topicId, name }: TopicReference): TopicReference {
  return { topicId, name }
}

export function publicTopic(topic: TopicRecord): PublicTopic {
  const { publicPostCount, discoverable } = topic
  if (!Number.isSafeInteger(publicPostCount) || publicPostCount < 0 || discoverable !== (publicPostCount > 0)) {
    throw new CommunityError('UNAVAILABLE')
  }
  return { ...topicReference(topic), publicPostCount }
}

export function publicTopicReferences(post: Pick<PostRecord, 'topics'>): TopicReference[] {
  return (post.topics ?? []).map((item) => {
    if (typeof item !== 'object' || item === null || !('topicId' in item) || !isTopicId(item.topicId)
      || !('name' in item) || typeof item.name !== 'string') {
      throw new CommunityError('UNAVAILABLE')
    }
    return topicReference({ topicId: item.topicId, name: item.name })
  })
}

export async function topicStorage<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  }
  catch (error) {
    if (error instanceof CommunityError) {
      throw error
    }
    throw new CommunityError('UNAVAILABLE')
  }
}
