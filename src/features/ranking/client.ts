import type { RankCompareData, RankListData, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { CloudErrorCode, CloudMutationV1, CloudSuccessV1 } from '../../../shared/cloud/index.ts'
import type { RankingClientFailure, RankingClientResult, RankingCloudPort, RankingPublicationStatus, RankingRequestV1, RankListInput } from './contracts.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { isCanonicalRoundId, isCursor, isId, isInRankingWindow, isNonNegativeInteger, isRankCompareData, isRankListData, isRankStatusData, isRecordId, isScoreReport, MAX_CHECK_RECORD_IDS, RANKING_WINDOW_MS } from './validation.ts'

function invalidInput(code: CloudErrorCode, field: string): RankingClientFailure {
  return { ok: false, kind: 'validation', outcome: 'rejected', error: { code, retryable: false, issues: [{ field, reason: 'invalid_value' }] } }
}

function isMutation(value: CloudMutationV1): boolean {
  return value != null && isId(value.requestId) && isNonNegativeInteger(value.startedAtMs)
}

export function createRankingClient(cloud: RankingCloudPort, now: () => number = Date.now) {
  let clockOffsetMs: number | null = null
  let sequence = 0
  let latestClockSequence = 0

  async function call<Data>(request: RankingRequestV1, validate: (data: unknown) => data is Data): Promise<CloudSuccessV1<Data> | RankingClientFailure> {
    const sentAt = now()
    const callSequence = ++sequence
    const mayWrite = request.op === 'ranking.publish' || request.op === 'ranking.withdraw'
    try {
      const result = await cloud.call(request, validate)
      if (!isId(result.requestId) || !isNonNegativeInteger(result.serverTimeMs) || (result.ok && !validate(result.data))) {
        throw new WechatCloudError('invalid-response')
      }
      if (callSequence > latestClockSequence) {
        const receivedAt = now()
        const midpoint = sentAt <= receivedAt ? sentAt + Math.floor((receivedAt - sentAt) / 2) : receivedAt
        clockOffsetMs = result.serverTimeMs - midpoint
        latestClockSequence = callSequence
      }
      return result.ok
        ? result
        : {
            ...result,
            kind: 'business',
            outcome: mayWrite && result.error.code === 'UNAVAILABLE' ? 'unknown' : 'rejected',
          }
    }
    catch (error) {
      const kind = error instanceof WechatCloudError ? error.reason : 'transport'
      return {
        ok: false,
        kind,
        outcome: mayWrite && kind !== 'not-configured' ? 'unknown' : 'rejected',
        error: { code: 'UNAVAILABLE', retryable: true },
      }
    }
  }

  async function list(input: RankListInput = {}, sessionToken?: string): Promise<RankingClientResult<'ranking.list'>> {
    const { cursor, limit, checkRecordIds, includeMineRevision } = input
    if (cursor !== undefined && !isCursor(cursor)) {
      return invalidInput('CURSOR_INVALID', 'cursor')
    }
    if (limit !== undefined && (!isNonNegativeInteger(limit) || limit < 1 || limit > 50)) {
      return invalidInput('BAD_REQUEST', 'limit')
    }
    if (checkRecordIds !== undefined && (!Array.isArray(checkRecordIds) || checkRecordIds.length > MAX_CHECK_RECORD_IDS || !Array.from(checkRecordIds).every(isRecordId))) {
      return invalidInput('BAD_REQUEST', 'checkRecordIds')
    }
    if (sessionToken !== undefined && !isId(sessionToken)) {
      return invalidInput('AUTH_REQUIRED', 'sessionToken')
    }
    if (includeMineRevision !== undefined && (includeMineRevision !== true || sessionToken === undefined)) {
      return invalidInput('BAD_REQUEST', 'includeMineRevision')
    }
    const checked = checkRecordIds ? [...new Set(checkRecordIds)] : []
    const request: RankingRequestV1<'ranking.list'> = {
      v: 1,
      op: 'ranking.list',
      input: {
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
        ...(checked.length ? { checkRecordIds: checked } : {}),
        ...(includeMineRevision ? { includeMineRevision } : {}),
      },
      ...(sessionToken === undefined ? {} : { sessionToken }),
    }
    function validate(data: unknown, withRevision: boolean): data is RankListData {
      return isRankListData(data) && data.items.length <= (limit ?? 20)
        && (cursor === undefined || data.nextCursor !== cursor)
        && (sessionToken !== undefined || data.items.every(item => item.mine === undefined))
        && (withRevision || data.items.every(item => item.mineRevision === undefined))
        && data.unavailableRecordIds.every(id => checked.includes(id))
    }
    const result = await call(request, (data): data is RankListData => validate(data, includeMineRevision === true))
    if (includeMineRevision && !result.ok && result.error.code === 'BAD_REQUEST'
      && result.error.issues?.some(issue => issue.field === 'input' && issue.reason === 'invalid_list_input')) {
      const { includeMineRevision: _includeMineRevision, ...legacyInput } = request.input
      return call({ ...request, input: legacyInput }, (data): data is RankListData => validate(data, false))
    }
    return result
  }

  async function compare(scoreReport: ScoreReportV1): Promise<RankingClientResult<'ranking.compare'>> {
    if (!isScoreReport(scoreReport)) {
      return invalidInput('INVALID_SCORE', 'scoreReport')
    }
    const report = { ...scoreReport }
    return call({ v: 1, op: 'ranking.compare', input: { scoreReport: report } }, (data): data is RankCompareData =>
      isRankCompareData(data) && data.nodeId === report.nodeId && data.methodId === report.methodId
      && isInRankingWindow(report.finishedAtMs, data.asOfMs))
  }

  async function status(roundId: string, sessionToken: string): Promise<RankingClientResult<'ranking.status'>> {
    if (!isId(sessionToken)) {
      return invalidInput('AUTH_REQUIRED', 'sessionToken')
    }
    if (!isCanonicalRoundId(roundId) || roundId.startsWith('local-')) {
      return invalidInput('BAD_REQUEST', 'roundId')
    }
    return call({ v: 1, op: 'ranking.status', input: { roundId }, sessionToken }, isRankStatusData)
  }

  async function publish(scoreReport: ScoreReportV1, expectedRevision: number, sessionToken: string, mutation: CloudMutationV1): Promise<RankingClientResult<'ranking.publish'>> {
    if (!isId(sessionToken)) {
      return invalidInput('AUTH_REQUIRED', 'sessionToken')
    }
    if (!isScoreReport(scoreReport)) {
      return invalidInput('INVALID_SCORE', 'scoreReport')
    }
    if (!isNonNegativeInteger(expectedRevision)) {
      return invalidInput('BAD_REQUEST', 'expectedRevision')
    }
    if (!isMutation(mutation)) {
      return invalidInput('BAD_REQUEST', 'mutation')
    }
    const report = { ...scoreReport }
    return call({
      v: 1,
      op: 'ranking.publish',
      input: { scoreReport: report, expectedRevision },
      sessionToken,
      mutation: { requestId: mutation.requestId, startedAtMs: mutation.startedAtMs },
    }, (data): data is RankingPublicationStatus =>
      isRankStatusData(data) && data.state !== 'unpublished'
      && data.expiresAtMs === report.finishedAtMs + RANKING_WINDOW_MS && data.revision >= expectedRevision)
  }

  async function withdraw(recordId: string, expectedRevision: number, sessionToken: string, mutation: CloudMutationV1): Promise<RankingClientResult<'ranking.withdraw'>> {
    if (!isId(sessionToken)) {
      return invalidInput('AUTH_REQUIRED', 'sessionToken')
    }
    if (!isRecordId(recordId)) {
      return invalidInput('BAD_REQUEST', 'recordId')
    }
    if (!isNonNegativeInteger(expectedRevision)) {
      return invalidInput('BAD_REQUEST', 'expectedRevision')
    }
    if (!isMutation(mutation)) {
      return invalidInput('BAD_REQUEST', 'mutation')
    }
    return call({
      v: 1,
      op: 'ranking.withdraw',
      input: { recordId, expectedRevision },
      sessionToken,
      mutation: { requestId: mutation.requestId, startedAtMs: mutation.startedAtMs },
    }, (data): data is RankingPublicationStatus =>
      isRankStatusData(data) && data.state !== 'unpublished' && data.recordId === recordId && data.revision >= expectedRevision)
  }

  return {
    list,
    compare,
    status,
    publish,
    withdraw,
    getClockOffsetMs: () => clockOffsetMs,
    serverNowMs: () => now() + (clockOffsetMs ?? 0),
  }
}

export type RankingClient = ReturnType<typeof createRankingClient>
