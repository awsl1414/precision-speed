import type { CommunityCategory } from '../community/contracts.ts'

// 举报与维护页的 DTO，字段与 Hub 契约 5.3 的 `ReportItem`/`ReportDetail`/`Resolution` 一致。
// `hub-client.ts` 负责把线上响应投影成这些形状；页面只依赖这里，不再引用旧云信封。

export type ReportTargetType = 'post' | 'reply'
export type ReportReason = 'spam' | 'personalInfo' | 'inappropriate' | 'other'
export type ReportState = 'pending' | 'processed'
export type ReportOutcome = 'takenDown' | 'targetRemoved'

export interface ReportTarget {
  readonly targetType: ReportTargetType
  readonly targetId: string
}

export type ReportItem = {
  reportId: string
  targetType: ReportTargetType
  preview: string
  reason: ReportReason
  reportedAtMs: number
} & ({ state: 'pending', outcome?: never } | { state: 'processed', outcome: ReportOutcome })

export type ReportDetail = ReportItem & {
  postId?: string
  category?: CommunityCategory
  title?: string
  body?: string
  targetRevision: number
  /**
   * Hub 的举报详情不带图片引用（维护者按案件视图单独取图）；
   * 页面保留该字段以关闭图片组件，由投影层补空集合。
   */
  imageIds: readonly string[]
}

export interface ModerationInputByOperation {
  'community.report': ReportTarget & { reason: ReportReason }
  'moderation.reports': { state?: ReportState, cursor?: string, limit?: number }
  'moderation.report': { reportId: string }
  'moderation.takeDown': { reportId: string, expectedTargetRevision: number }
}

export interface ModerationResolution {
  reportId: string
  state: 'processed'
  outcome: ReportOutcome
  processedAtMs: number
}

export interface ModerationDataByOperation {
  'community.report': { result: 'submitted' | 'duplicate', reportId: string }
  'moderation.takeDown': ModerationResolution
}
