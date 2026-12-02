import type { RankCompareData, RankListData, RankStatusData, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { CloudFailureV1, CloudMutationV1, CloudRequestV1, CloudResponseV1, CloudSuccessV1 } from '../../../shared/cloud/index.ts'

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

/**
 * 单次响应的数据校验器：只有通过校验的数据才进入业务层。
 */
export type CloudResponseValidator<Data> = (value: unknown) => value is Data

/**
 * 排行客户端所需的云调用面。按 `shared/cloud` 的请求／响应契约声明，不引用具体
 * 传输实现：任何满足同一契约的端口都能注入，特征层也不反向依赖
 * `platform/wechat/cloud.ts` 的旧云装配。
 */
export interface RankingCloudPort {
  call: <Data>(request: CloudRequestV1, validate: CloudResponseValidator<Data>) => Promise<CloudResponseV1<Data>>
}
