import type { CursorPage } from '../../platform/hub/dto.ts'
import type { HubFailure } from '../../platform/hub/failure.ts'
import { CommunityReadError } from '../community/index.ts'
import type { ModerationDataByOperation, ModerationInputByOperation, ReportDetail, ReportItem } from './contracts.ts'

export class ModerationError extends CommunityReadError {
  readonly retryable: boolean

  constructor(error: HubFailure) {
    super(error.code)
    this.retryable = error.retryable
  }
}

/**
 * 举报与维护页消费的端口。只有 Hub 实现（`hub-client.ts`），
 * 未装配时由 `sources.ts` 给出全操作不可用的闭锁端口。
 */
export interface ModerationPort {
  /** `actionKey` 就是出站的 `Idempotency-Key`；页面只保留同一个键重试，不另造动作时间。 */
  readonly submit: (input: ModerationInputByOperation['community.report'], sessionToken: string, actionKey: string) => Promise<ModerationDataByOperation['community.report']>
  readonly list: (input: ModerationInputByOperation['moderation.reports'], sessionToken: string) => Promise<CursorPage<ReportItem>>
  readonly detail: (reportId: string, sessionToken: string) => Promise<ReportDetail>
  readonly takeDown: (input: ModerationInputByOperation['moderation.takeDown'], sessionToken: string, actionKey: string) => Promise<ModerationDataByOperation['moderation.takeDown']>
}

export type ModerationClient = ModerationPort
