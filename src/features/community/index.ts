import type { HubFailureCode } from '../../platform/hub/failure.ts'
import type { CommunityCategory } from './contracts.ts'
import type { ScoreReportAttachment } from './score-report.ts'

export type { CommunityCategory, CommunityClient, PostDetail, PostSummary, ReplyItem, TopicReference } from './contracts.ts'

export class CommunityReadError extends Error {
  readonly code: HubFailureCode

  constructor(code: HubFailureCode) {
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

/**
 * 契约第 6 节的帖子附件快照：只有来源与三项读数。
 *
 * 不含 `resultId`、`roundId`、节点、网络制式、IP 或设备；旧的 `userShared` 与 `nodeLabel`
 * 已作废，出现即视为协议违约，不按「多给了一点」放行。
 */
export function isPostScoreAttachment(value: unknown): value is ScoreReportAttachment {
  if (!hasFields(value, ['source', 'downloadBps', 'uploadBps', 'latencyMs'])) {
    return false
  }
  const { source, downloadBps, uploadBps, latencyMs } = value
  const positive = (rate: unknown) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0
  return source === 'userShare' && positive(downloadBps) && positive(uploadBps)
    && typeof latencyMs === 'number' && latencyMs >= 0 && latencyMs <= 30_000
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
