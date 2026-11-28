import type { RankCompareData, RankListData, RankStatusData, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { CloudFailureV1, CloudMutationV1, CloudRequestV1, CloudSuccessV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'

export interface RankListInput {
  cursor?: string
  limit?: number
  checkRecordIds?: readonly string[]
  includeMineRevision?: true
}

interface RankingInputByOperation {
  'ranking.list': RankListInput
  'ranking.compare': { scoreReport: ScoreReportV1 }
  'ranking.status': { roundId: string }
  'ranking.publish': { scoreReport: ScoreReportV1, expectedRevision: number }
  'ranking.withdraw': { recordId: string, expectedRevision: number }
}

export type RankingOperation = keyof RankingInputByOperation

type RankStatusFields = Required<Pick<RankStatusData, 'recordId' | 'expiresAtMs' | 'revision'>>

export type RankingPublicationStatus
  = | { state: Extract<RankStatusData['state'], 'unpublished'>, revision: 0 }
    | (RankStatusFields & { state: Exclude<RankStatusData['state'], 'unpublished'> })

interface RankingDataByOperation {
  'ranking.list': RankListData
  'ranking.compare': RankCompareData
  'ranking.status': RankingPublicationStatus
  'ranking.publish': RankingPublicationStatus
  'ranking.withdraw': RankingPublicationStatus
}

export type RankingRequestV1<Operation extends RankingOperation = RankingOperation> = {
  [Op in Operation]: Omit<CloudRequestV1<Op, RankingInputByOperation[Op]>, 'sessionToken' | 'mutation'> & (
    Op extends 'ranking.list' ? { sessionToken?: string }
      : Op extends 'ranking.compare' ? object
        : { sessionToken: string } & (Op extends 'ranking.status' ? object : { mutation: CloudMutationV1 })
  )
}[Operation]

export interface RankingClientFailure {
  readonly ok: false
  readonly kind: 'validation' | 'business' | 'not-configured' | 'transport' | 'invalid-response'
  readonly outcome: 'rejected' | 'unknown'
  readonly error: Readonly<CloudFailureV1['error']>
  readonly requestId?: string
  readonly serverTimeMs?: number
}

export type RankingClientResult<Operation extends RankingOperation>
  = CloudSuccessV1<RankingDataByOperation[Operation]> | RankingClientFailure

export type RankingCloudPort = Pick<ReturnType<typeof createWechatCloud>, 'call'>
