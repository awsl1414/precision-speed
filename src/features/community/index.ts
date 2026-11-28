import type { CloudErrorCode, CloudPageV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem } from './contracts.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'

export type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem } from './contracts.ts'

export class CommunityReadError extends Error {
  readonly code: CloudErrorCode

  constructor(code: CloudErrorCode) {
    super(code)
    this.code = code
  }
}

const summaryFields = ['postId', 'category', 'title', 'excerpt', 'nickname', 'publishedAtMs', 'replyCount', 'topics', 'moreTopics', 'imageCount']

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

function isEmptyArray(value: unknown): value is readonly [] {
  return Array.isArray(value) && value.length === 0
}

function hasOwnership(value: Record<string, unknown>): boolean {
  return !Object.keys(value).includes('mine') || value.mine === true
}

function hasSummaryData(value: Record<string, unknown>): boolean {
  return isText(value.postId)
    && (value.category === 'networkExperience' || value.category === 'broadbandPlan')
    && isText(value.title)
    && isText(value.excerpt)
    && isText(value.nickname)
    && isTimestamp(value.publishedAtMs)
    && isInteger(value.replyCount)
    && isEmptyArray(value.topics)
    && value.moreTopics === false
    && value.imageCount === 0
    && hasOwnership(value)
}

function isSummary(value: unknown): value is PostSummary {
  return hasFields(value, summaryFields, ['mine']) && hasSummaryData(value)
}

function isDetail(value: unknown): value is PostDetail {
  return hasFields(value, [...summaryFields, 'body', 'imageIds', 'revision'], ['mine'])
    && hasSummaryData(value)
    && isText(value.body)
    && isEmptyArray(value.imageIds)
    && isInteger(value.revision) && value.revision > 0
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
    list({ category, cursor, limit } = {}) {
      const input = {
        ...(category === undefined ? {} : { category }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
      return read('community.list', input, (value): value is CloudPageV1<PostSummary> => {
        return isPage(value, isSummary, limit ?? 20)
          && (category === undefined || value.items.every(item => item.category === category))
      })
    },
    post({ postId }, sessionToken) {
      return read('community.post', { postId }, (value): value is PostDetail => isDetail(value) && value.postId === postId, sessionToken)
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
  return error instanceof WechatCloudError && error.reason === 'not-configured' ? '社区服务暂未开放。' : fallback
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
