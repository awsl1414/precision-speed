import type { CloudFailureV1, CloudMutationV1, CloudPageV1 } from '../../../shared/cloud/index.ts'
import type { ModerationDataByOperation, ModerationInputByOperation, ReportDetail, ReportItem } from '../../../shared/cloud/moderation.ts'
import { CommunityReadError } from '../community/index.ts'

export class ModerationError extends CommunityReadError {
  readonly retryable: boolean

  constructor(error: CloudFailureV1['error']) {
    super(error.code)
    this.retryable = error.retryable
  }
}

/**
 * 举报与维护页消费的端口。只有 Hub 实现（`hub-client.ts`），
 * 未装配时由 `sources.ts` 给出全操作不可用的闭锁端口。
 */
export interface ModerationPort {
  readonly submit: (input: ModerationInputByOperation['community.report'], sessionToken: string, mutation: CloudMutationV1) => Promise<ModerationDataByOperation['community.report']>
  readonly list: (input: ModerationInputByOperation['moderation.reports'], sessionToken: string) => Promise<CloudPageV1<ReportItem>>
  readonly detail: (reportId: string, sessionToken: string) => Promise<ReportDetail>
  readonly takeDown: (input: ModerationInputByOperation['moderation.takeDown'], sessionToken: string, mutation: CloudMutationV1) => Promise<ModerationDataByOperation['moderation.takeDown']>
}

export type ModerationClient = ModerationPort
