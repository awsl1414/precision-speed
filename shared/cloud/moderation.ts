import type { CloudMutationV1, CloudPageV1, CloudRequestV1, CloudResponseV1 } from './index.ts'

export type ReportTargetType = 'post' | 'reply'
export type ReportReason = 'spam' | 'personalInfo' | 'inappropriate' | 'other'
export type ReportState = 'pending' | 'processed'
export type ReportOutcome = 'takenDown' | 'targetRemoved'

export interface ReportTarget {
  targetType: ReportTargetType
  targetId: string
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
  category?: 'networkExperience' | 'broadbandPlan'
  title?: string
  body?: string
  targetRevision: number
  imageIds: string[]
}

export interface ModerationInputByOperation {
  'community.report': ReportTarget & { reason: ReportReason }
  'moderation.reports': { state?: ReportState, cursor?: string, limit?: number }
  'moderation.report': { reportId: string }
  'moderation.takeDown': { reportId: string, expectedTargetRevision: number }
}

export interface ModerationDataByOperation {
  'community.report': { result: 'submitted' | 'duplicate', reportId: string }
  'moderation.reports': CloudPageV1<ReportItem>
  'moderation.report': ReportDetail
  'moderation.takeDown': { reportId: string, state: 'processed', outcome: ReportOutcome, processedAtMs: number }
}

export type ModerationOperation = keyof ModerationInputByOperation
export type ModerationMutationOperation = 'community.report' | 'moderation.takeDown'

export type ModerationRequestV1<Operation extends ModerationOperation = ModerationOperation> = {
  [Op in Operation]: CloudRequestV1<Op, ModerationInputByOperation[Op]> & { sessionToken: string }
    & (Op extends ModerationMutationOperation ? { mutation: CloudMutationV1 } : { mutation?: never })
}[Operation]

export type ModerationResponseV1<Operation extends ModerationOperation = ModerationOperation> = CloudResponseV1<ModerationDataByOperation[Operation]>
