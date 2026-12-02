import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudErrorCode, CloudPageV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { TopicReference } from '../../../shared/cloud/topics.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem } from './contracts.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { hasCommunityImageCover, isCommunityImageIds } from '../community-media/image-projection.ts'
import { serviceUnavailable } from '../service-availability/copy.ts'

export type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem } from './contracts.ts'

export class CommunityReadError extends Error {
  readonly code: CloudErrorCode

  constructor(code: CloudErrorCode) {
    super(code)
    this.code = code
  }
}

export const postSummaryFields = ['postId', 'category', 'title', 'excerpt', 'nickname', 'publishedAtMs', 'replyCount']
const optionalPostFields = ['mine', 'topics', 'moreTopics', 'imageCount', 'coverImageId']

type LegacyPostFields = 'topics' | 'moreTopics' | 'imageCount'
type SummaryPayload = Omit<PostSummary, LegacyPostFields> & Partial<Pick<PostSummary, LegacyPostFields>>
type DetailPayload = SummaryPayload & Pick<PostDetail, 'body' | 'revision' | 'attachment'> & Partial<Pick<PostDetail, 'imageIds'>>

export function hasFields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const keys = Object.keys(value)
  return required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key))
}

export function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isTimestamp(value: unknown): value is number {
  return isInteger(value) && value <= 8_640_000_000_000_000
}

function hasOwnership(value: Record<string, unknown>): boolean {
  return !('mine' in value) || value.mine === true
}

export function hasPostSummaryData(value: Record<string, unknown>): boolean {
  return isText(value.postId)
    && (value.category === 'networkExperience' || value.category === 'broadbandPlan')
    && isText(value.title)
    && isText(value.excerpt)
    && isText(value.nickname)
    && isTimestamp(value.publishedAtMs)
    && isInteger(value.replyCount)
    && hasOwnership(value)
}

export function isTopicId(value: unknown): value is string {
  return isText(value) && value.trim() === value
}

export function isTopicName(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const name = validateTopicName(value)
  return name.ok && name.displayName === value
}

function isPostTopic(value: unknown): value is TopicReference {
  return hasFields(value, ['topicId', 'name']) && isTopicId(value.topicId) && isTopicName(value.name)
}

function isPostTopics(value: unknown, limit: number): value is readonly TopicReference[] {
  if (!Array.isArray(value) || value.length > limit) {
    return false
  }
  const topics = Array.from(value)
  return topics.every(isPostTopic) && new Set(topics.map(topic => topic.topicId)).size === topics.length
}

export function hasPostSummaryTopics(topics: unknown, moreTopics: unknown): boolean {
  return isPostTopics(topics, 2)
    && (moreTopics === false || (isInteger(moreTopics) && moreTopics <= (topics.length === 2 ? 3 : 0)))
}

function isSummary(value: unknown): value is SummaryPayload {
  if (!hasFields(value, postSummaryFields, optionalPostFields)) {
    return false
  }
  const { topics = [], moreTopics = false, imageCount = 0 } = value
  return hasPostSummaryData(value) && hasCommunityImageCover(imageCount, value.coverImageId) && hasPostSummaryTopics(topics, moreTopics)
}

export function isPostScoreAttachment(value: unknown): value is AuthorScoreAttachment {
  if (!hasFields(value, ['nodeLabel', 'source', 'downloadBps', 'uploadBps', 'latencyMs', 'networkType'])) {
    return false
  }
  const { source, nodeLabel, downloadBps, uploadBps, latencyMs, networkType } = value
  const positive = (rate: unknown) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0
  return source === 'userShared' && isText(nodeLabel) && positive(downloadBps) && positive(uploadBps)
    && typeof latencyMs === 'number' && latencyMs >= 0 && latencyMs <= 30_000
    && typeof networkType === 'string' && ['wifi', '2g', '3g', '4g', '5g', 'unknown'].includes(networkType)
}

function isDetail(value: unknown): value is DetailPayload {
  if (!hasFields(value, [...postSummaryFields, 'body', 'revision'], [...optionalPostFields, 'imageIds', 'attachment'])) {
    return false
  }
  const { topics = [], moreTopics = false, imageCount = 0, imageIds = [] } = value
  return hasPostSummaryData(value)
    && isPostTopics(topics, 5)
    && (moreTopics === false || moreTopics === 0 || (topics.length > 2 && moreTopics === topics.length - 2))
    && isText(value.body)
    && isCommunityImageIds(imageIds) && imageCount === imageIds.length
    && (!('coverImageId' in value) || (imageIds.length > 0 && value.coverImageId === imageIds[0]))
    && (!('attachment' in value) || isPostScoreAttachment(value.attachment))
    && isInteger(value.revision) && value.revision > 0
}

function withPostDefaults<Post extends SummaryPayload>(post: Post): Post & PostSummary {
  return { ...post, topics: post.topics ?? [], moreTopics: post.moreTopics ?? false, imageCount: post.imageCount ?? 0 }
}

export function isReply(value: unknown): value is ReplyItem {
  return hasFields(value, ['replyId', 'nickname', 'body', 'publishedAtMs'], ['mine'])
    && isText(value.replyId)
    && isText(value.nickname)
    && isText(value.body)
    && isTimestamp(value.publishedAtMs)
    && hasOwnership(value)
}

function isPage<Item extends { publishedAtMs: number }>(
  value: unknown,
  isItem: (item: unknown) => item is Item,
  limit: number,
): value is CloudPageV1<Item> {
  if (!hasFields(value, ['items', 'nextCursor', 'asOfMs']) || !isTimestamp(value.asOfMs)) {
    return false
  }
  const { items, nextCursor, asOfMs } = value
  return (nextCursor === null || isText(nextCursor))
    && Array.isArray(items) && items.length <= limit
    && Array.from(items).every(item => isItem(item) && item.publishedAtMs <= asOfMs)
}

export function createCommunityClient(call: ReturnType<typeof createWechatCloud>['call']): CommunityClient {
  async function read<Data>(
    op: `community.${keyof CommunityClient}`,
    input: CloudRequestV1['input'],
    validate: (value: unknown) => value is Data,
    sessionToken?: string,
  ): Promise<Data> {
    const response = await call({ v: 1, op, input, ...(sessionToken ? { sessionToken } : {}) }, validate)
    if (!response.ok) {
      throw new CommunityReadError(response.error.code)
    }
    return response.data
  }

  return {
    async list({ category, cursor, limit } = {}) {
      const input = {
        ...(category === undefined ? {} : { category }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
      const page = await read('community.list', input, (value): value is CloudPageV1<SummaryPayload> => {
        return isPage(value, isSummary, limit ?? 20)
          && (category === undefined || value.items.every(item => item.category === category))
      })
      return { ...page, items: page.items.map(withPostDefaults) }
    },
    async post({ postId }, sessionToken) {
      const post = await read('community.post', { postId }, (value): value is DetailPayload => isDetail(value) && value.postId === postId, sessionToken)
      return { ...withPostDefaults(post), imageIds: post.imageIds ?? [] }
    },
    replies({ postId, cursor, limit }, sessionToken) {
      const input = {
        postId,
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
      return read('community.replies', input, (value): value is CloudPageV1<ReplyItem> => isPage(value, isReply, limit ?? 20), sessionToken)
    },
  }
}

export function isMissingPost(error: unknown): boolean {
  return error instanceof CommunityReadError && error.code === 'NOT_FOUND'
}

export function describeReadError(error: unknown, fallback: string): string {
  return error instanceof WechatCloudError && error.reason === 'not-configured' ? serviceUnavailable('社区') : fallback
}

export const categoryLabels: Record<CommunityCategory, string> = {
  networkExperience: '网络体验',
  broadbandPlan: '宽带套餐',
}

export function formatCommunityTime(timestamp: number): string {
  const date = new Date(timestamp)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()} 年 `
  return `${year}${date.getMonth() + 1} 月 ${date.getDate()} 日 ${hours}:${minutes}`
}
