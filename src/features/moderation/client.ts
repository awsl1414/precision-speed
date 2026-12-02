import type { CloudFailureV1, CloudMutationV1, CloudPageV1 } from '../../../shared/cloud/index.ts'
import type { ModerationDataByOperation, ModerationInputByOperation, ModerationRequestV1, ReportDetail, ReportItem } from '../../../shared/cloud/moderation.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import { isCommunityImageId, isCommunityImageIds } from '../community-media/image-projection.ts'
import { CommunityReadError } from '../community/index.ts'

const itemFields = ['reportId', 'targetType', 'preview', 'reason', 'reportedAtMs', 'state', 'outcome']
const detailFields = [...itemFields, 'postId', 'category', 'title', 'body', 'targetRevision', 'imageIds']

export class ModerationError extends CommunityReadError {
  readonly retryable: boolean

  constructor(error: CloudFailureV1['error']) {
    super(error.code)
    this.retryable = error.retryable
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hasOnly(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).every(key => fields.includes(key))
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
}

function isOutcome(value: unknown) {
  return value === 'takenDown' || value === 'targetRemoved'
}

function isReportItem(value: unknown): value is ReportItem {
  return isRecord(value) && isId(value.reportId)
    && (value.targetType === 'post' || value.targetType === 'reply')
    && (value.reason === 'spam' || value.reason === 'personalInfo' || value.reason === 'inappropriate' || value.reason === 'other')
    && typeof value.preview === 'string' && isTimestamp(value.reportedAtMs)
    && ((value.state === 'pending' && value.outcome === undefined) || (value.state === 'processed' && isOutcome(value.outcome)))
}

function isReportPage(value: unknown, limit: number): value is CloudPageV1<ReportItem> {
  if (!isRecord(value) || !hasOnly(value, ['items', 'nextCursor', 'asOfMs'])) {
    return false
  }
  const { items, nextCursor, asOfMs } = value
  return isTimestamp(asOfMs) && (nextCursor === null || isId(nextCursor))
    && Array.isArray(items) && items.length <= limit
    && Array.from(items).every(item => isReportItem(item) && hasOnly(item, itemFields) && item.reportedAtMs <= asOfMs)
}

function isReportDetail(value: unknown): value is ReportDetail {
  if (!isRecord(value) || !hasOnly(value, detailFields)) {
    return false
  }
  const { targetRevision, postId, category, title, body, imageIds } = value
  return isReportItem(value)
    && typeof targetRevision === 'number' && Number.isSafeInteger(targetRevision) && targetRevision >= 1
    && (postId === undefined || (value.targetType === 'post' && isId(postId)))
    && (category === undefined || (value.targetType === 'post' && (category === 'networkExperience' || category === 'broadbandPlan')))
    && (title === undefined || (value.targetType === 'post' && typeof title === 'string'))
    && (body === undefined || typeof body === 'string')
    && isCommunityImageIds(imageIds)
    && (imageIds.length === 0 || (value.targetType === 'post' && isCommunityImageId(postId) && isCommunityImageId(value.reportId)))
}

/**
 * 举报与维护页消费的端口。旧云 `createModerationClient` 与 Hub
 * `createHubModerationClient` 都实现它，页面只认这一个形状。
 */
export interface ModerationPort {
  readonly submit: (input: ModerationInputByOperation['community.report'], sessionToken: string, mutation: CloudMutationV1) => Promise<ModerationDataByOperation['community.report']>
  readonly list: (input: ModerationInputByOperation['moderation.reports'], sessionToken: string) => Promise<CloudPageV1<ReportItem>>
  readonly detail: (reportId: string, sessionToken: string) => Promise<ReportDetail>
  readonly takeDown: (input: ModerationInputByOperation['moderation.takeDown'], sessionToken: string, mutation: CloudMutationV1) => Promise<ModerationDataByOperation['moderation.takeDown']>
}

export function createModerationClient(call: ReturnType<typeof createWechatCloud>['call']): ModerationPort {
  async function request<Data>(input: ModerationRequestV1, validate: (value: unknown) => value is Data): Promise<Data> {
    const result = await call(input, validate)
    if (!result.ok) {
      if (result.error.code === 'BAD_REQUEST' && result.error.issues?.some(issue => issue.field === 'op' && issue.reason === 'unsupported_operation')) {
        throw new ModerationError({ code: 'UNAVAILABLE', retryable: true })
      }
      throw new ModerationError(result.error)
    }
    return result.data
  }

  return {
    submit(input: ModerationInputByOperation['community.report'], sessionToken: string, mutation: CloudMutationV1) {
      return request({ v: 1, op: 'community.report', input, sessionToken, mutation }, (value): value is ModerationDataByOperation['community.report'] =>
        isRecord(value) && hasOnly(value, ['result', 'reportId'])
        && (value.result === 'submitted' || value.result === 'duplicate') && isId(value.reportId))
    },
    list({ state, cursor, limit }: ModerationInputByOperation['moderation.reports'], sessionToken: string) {
      const input = {
        ...(state === undefined ? {} : { state }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
      return request({ v: 1, op: 'moderation.reports', input, sessionToken }, (value): value is CloudPageV1<ReportItem> =>
        isReportPage(value, limit ?? 20) && (state === undefined || value.items.every(item => item.state === state)))
    },
    detail(reportId: string, sessionToken: string) {
      return request({ v: 1, op: 'moderation.report', input: { reportId }, sessionToken }, (value): value is ReportDetail => isReportDetail(value) && value.reportId === reportId)
    },
    takeDown(input: ModerationInputByOperation['moderation.takeDown'], sessionToken: string, mutation: CloudMutationV1) {
      return request({ v: 1, op: 'moderation.takeDown', input, sessionToken, mutation }, (value): value is ModerationDataByOperation['moderation.takeDown'] =>
        isRecord(value) && hasOnly(value, ['reportId', 'state', 'outcome', 'processedAtMs'])
        && value.reportId === input.reportId && value.state === 'processed'
        && isOutcome(value.outcome) && isTimestamp(value.processedAtMs))
    },
  }
}

export type ModerationClient = ModerationPort
