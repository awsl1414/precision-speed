import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudErrorCode } from '../../../shared/cloud/index.ts'
import type { CommunityCategory } from './contracts.ts'

export type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem } from './contracts.ts'

export class CommunityReadError extends Error {
  readonly code: CloudErrorCode

  constructor(code: CloudErrorCode) {
    super(code)
    this.code = code
  }
}

/** 写入、作者与举报响应共用的与会校验：字段集合必须恰好落在声明范围内。 */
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

export function isMissingPost(error: unknown): boolean {
  return error instanceof CommunityReadError && error.code === 'NOT_FOUND'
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
