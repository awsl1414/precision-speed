import type { CloudPageV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import type { PostSummary } from '../community/contracts.ts'
import type { ExistingTopicSelection } from './draft-topics.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { CommunityReadError } from '../community/index.ts'

export interface PublicTopic extends ExistingTopicSelection {
  publicPostCount: number
}

export interface TopicSearchResult {
  items: PublicTopic[]
  exactTopicId?: string
}

export interface TopicPostSummary extends Omit<PostSummary, 'topics' | 'moreTopics' | 'imageCount'> {
  topics: readonly ExistingTopicSelection[]
  moreTopics: number | false
  imageCount: number
  coverImageId?: string
}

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

const summaryFields = ['postId', 'category', 'title', 'excerpt', 'nickname', 'publishedAtMs', 'replyCount', 'topics', 'moreTopics', 'imageCount']

function hasFields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const keys = Object.keys(value)
  return required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key))
}

export function isTopicId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isTimestamp(value: unknown): value is number {
  return isCount(value) && value <= 8_640_000_000_000_000
}

function isTopicName(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const name = validateTopicName(value)
  return name.ok && name.displayName === value
}

function isTopicRef(value: unknown): value is ExistingTopicSelection {
  return hasFields(value, ['topicId', 'name']) && isTopicId(value.topicId) && isTopicName(value.name)
}

function isPublicTopic(value: unknown): value is PublicTopic {
  return hasFields(value, ['topicId', 'name', 'publicPostCount'])
    && isTopicId(value.topicId) && isTopicName(value.name) && isCount(value.publicPostCount)
}

function isTopicPost(value: unknown): value is TopicPostSummary {
  return hasFields(value, summaryFields, ['coverImageId', 'mine'])
    && isText(value.postId)
    && (value.category === 'networkExperience' || value.category === 'broadbandPlan')
    && isText(value.title) && isText(value.excerpt) && isText(value.nickname)
    && isTimestamp(value.publishedAtMs) && isCount(value.replyCount)
    && Array.isArray(value.topics) && value.topics.length <= 2 && Array.from(value.topics).every(isTopicRef)
    && new Set(value.topics.map(topic => topic.topicId)).size === value.topics.length
    && (value.moreTopics === false || (isCount(value.moreTopics) && value.moreTopics <= (value.topics.length === 2 ? 3 : 0)))
    && isCount(value.imageCount) && value.imageCount <= 9
    && (!('coverImageId' in value) || (value.imageCount > 0 && isText(value.coverImageId)))
    && (!('mine' in value) || value.mine === true)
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
