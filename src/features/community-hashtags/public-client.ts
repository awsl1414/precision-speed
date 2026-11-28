import type { CloudPageV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import type { PostSummary } from '../community/contracts.ts'
import type { ExistingTopicSelection } from './draft-topics.ts'
import { hasCommunityImageCover } from '../community-media/image-projection.ts'
import { CommunityReadError, hasFields, hasPostSummaryData, hasPostSummaryTopics, isInteger, isText, isTimestamp, isTopicId, isTopicName, postSummaryFields } from '../community/index.ts'

export interface PublicTopic extends ExistingTopicSelection {
  publicPostCount: number
}

export interface TopicSearchResult {
  items: PublicTopic[]
  exactTopicId?: string
}

export type TopicPostSummary = PostSummary

export interface TopicPostPage extends CloudPageV1<TopicPostSummary> {
  topic: PublicTopic
}

export interface TopicPostInput {
  topicId: string
  cursor?: string
  limit?: number
}

export interface TopicSearchInput {
  query?: string
  limit?: number
}

const summaryFields = [...postSummaryFields, 'topics', 'moreTopics', 'imageCount']

function isPublicTopic(value: unknown): value is PublicTopic {
  return hasFields(value, ['topicId', 'name', 'publicPostCount'])
    && isTopicId(value.topicId) && isTopicName(value.name) && isInteger(value.publicPostCount)
}

function isTopicPost(value: unknown): value is TopicPostSummary {
  return hasFields(value, summaryFields, ['coverImageId', 'mine'])
    && hasPostSummaryData(value)
    && hasPostSummaryTopics(value.topics, value.moreTopics)
    && isInteger(value.imageCount) && value.imageCount <= 9
    && (!('coverImageId' in value) || hasCommunityImageCover(value.imageCount, value.coverImageId))
}

function isTopicPage(value: unknown, topicId: string, limit: number): value is TopicPostPage {
  if (!hasFields(value, ['topic', 'items', 'nextCursor', 'asOfMs'])
    || !isPublicTopic(value.topic) || value.topic.topicId !== topicId || !isTimestamp(value.asOfMs)) {
    return false
  }
  const { asOfMs, items, nextCursor } = value
  if ((nextCursor !== null && !isText(nextCursor)) || !Array.isArray(items) || items.length > limit) {
    return false
  }
  let previousTime = asOfMs
  return Array.from(items).every((item) => {
    if (!isTopicPost(item) || item.publishedAtMs > previousTime) {
      return false
    }
    previousTime = item.publishedAtMs
    return true
  })
}

export function createCommunityTopicClient(call: ReturnType<typeof createWechatCloud>['call']) {
  async function read<Data>(
    op: 'community.topicSearch' | 'community.topicPosts',
    input: CloudRequestV1['input'],
    validate: (value: unknown) => value is Data,
  ): Promise<Data> {
    const response = await call({ v: 1, op, input }, validate)
    if (!response.ok) {
      throw new CommunityReadError(response.error.code)
    }
    return response.data
  }

  return {
    topicSearch({ query, limit }: TopicSearchInput = {}) {
      const input = {
        ...(query === undefined || query.trim().length === 0 ? {} : { query }),
        ...(limit === undefined ? {} : { limit }),
      }
      return read('community.topicSearch', input, (value): value is TopicSearchResult => {
        if (!hasFields(value, ['items'], ['exactTopicId']) || !Array.isArray(value.items)
          || value.items.length > Math.min(20, limit ?? 20)) {
          return false
        }
        const items = Array.from(value.items)
        return items.every(item => isPublicTopic(item) && item.publicPostCount > 0)
          && new Set(items.map(item => item.topicId)).size === items.length
          && (!('exactTopicId' in value) || (isTopicId(value.exactTopicId) && items[0]?.topicId === value.exactTopicId))
      })
    },
    topicPosts({ topicId, cursor, limit }: TopicPostInput) {
      const input = {
        topicId,
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
      return read('community.topicPosts', input, (value): value is TopicPostPage => isTopicPage(value, topicId, limit ?? 20))
    },
  }
}
