import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { RankingResult, RankStatusData, ScorePair } from './model.ts'
import type { RankingServiceOptions, RankingTransaction, RankRecord } from './ports.ts'
import { prepareScoreClaim } from './claim.ts'
import { isRecordId } from './cursor.ts'
import { failure, hasOnlyKeys, isId, isInputObject, isInRankingWindow, isNonNegativeInteger, openSampleRevision, rankingWindowMs } from './model.ts'
import { hashRankingValues, parseScoreReport, projectScore, scoreKeyFor, scoreReportDigest, validateAdmission } from './score.ts'

const mutationFutureSkewMs = 5 * 60 * 1000
export const mutationRetentionMs = 30 * 24 * 60 * 60 * 1000

export function statusAt(record: RankRecord | null, ownerId: string, asOfMs: number): RankStatusData {
  if (!record || record.ownerId !== ownerId) {
    return { state: 'unpublished', revision: 0 }
  }
  const { state, recordId, expiresAtMs, revision } = record
  return { state: expiresAtMs <= asOfMs ? 'ended' : state, recordId, expiresAtMs, revision }
}

type RankMutation = (transaction: RankingTransaction, asOfMs: number) => Promise<RankingResult<RankRecord>>

async function nextSampleRevision(transaction: RankingTransaction, pair: ScorePair): Promise<number> {
  const revision = await transaction.getSampleRevision(pair)
  if (!isNonNegativeInteger(revision) || revision >= openSampleRevision - 1) {
    throw new Error('排行样本版本无效或已达上限')
  }
  return revision + 1
}

export function createRankingMutations({ scope, catalog, store }: RankingServiceOptions, readClock: () => number) {
  function mutate(
    op: 'ranking.publish' | 'ranking.withdraw',
    ownerId: string,
    recordId: string,
    mutation: CloudMutationV1 | undefined,
    payload: readonly unknown[],
    apply: RankMutation,
  ): Promise<RankingResult<RankStatusData>> {
    if (!isInputObject(mutation) || !hasOnlyKeys(mutation, ['requestId', 'startedAtMs'])
      || !isId(mutation.requestId) || !isNonNegativeInteger(mutation.startedAtMs)) {
      return Promise.resolve(failure('BAD_REQUEST', 'mutation', 'invalid_mutation'))
    }
    const { requestId, startedAtMs } = mutation
    const receiptKey = hashRankingValues('precision.ranking.receipt.v1', [scope.appId, scope.environmentId, ownerId, op, requestId])
    const payloadDigest = hashRankingValues('precision.ranking.mutation.v1', [startedAtMs, recordId, ...payload])

    return store.transaction(async (transaction) => {
      const asOfMs = readClock()
      if (startedAtMs <= asOfMs - rankingWindowMs || startedAtMs > asOfMs + mutationFutureSkewMs) {
        return failure('REQUEST_EXPIRED')
      }
      const receipt = await transaction.getMutationReceipt(receiptKey)
      if (receipt) {
        if (receipt.payloadDigest !== payloadDigest) {
          return failure('CONFLICT')
        }
        return { ok: true, data: statusAt(await transaction.getRecord(receipt.recordId), ownerId, asOfMs) }
      }

      const result = await apply(transaction, asOfMs)
      if (!result.ok) {
        return result
      }
      await transaction.insertMutationReceipt({ receiptKey, recordId, payloadDigest, purgeAtMs: asOfMs + mutationRetentionMs })
      return { ok: true, data: statusAt(result.data, ownerId, asOfMs) }
    })
  }

  return {
    async publish(input: unknown, mutation: CloudMutationV1 | undefined, ownerId: string): Promise<RankingResult<RankStatusData>> {
      if (!isInputObject(input) || !hasOnlyKeys(input, ['scoreReport', 'expectedRevision']) || !isNonNegativeInteger(input.expectedRevision)) {
        return failure('BAD_REQUEST', 'input', 'invalid_publish_input')
      }
      const { expectedRevision } = input
      const parsed = parseScoreReport(input.scoreReport)
      if (!parsed.ok) {
        return parsed
      }
      const report = parsed.data
      const recordId = scoreKeyFor(scope, report.roundId)
      return mutate('ranking.publish', ownerId, recordId, mutation, [expectedRevision, scoreReportDigest(report)], async (transaction, asOfMs) => {
        const validated = validateAdmission(report, catalog, asOfMs)
        if (!validated.ok) {
          return validated
        }
        if (!isInRankingWindow(report.finishedAtMs, asOfMs)) {
          return failure('SCORE_EXPIRED')
        }
        const prepared = await prepareScoreClaim(transaction, scope, validated.data, ownerId, asOfMs)
        if (!prepared.ok) {
          return prepared
        }
        const existing = await transaction.getRecord(recordId)
        if (existing && existing.ownerId !== ownerId) {
          return failure('INVALID_SCORE', 'scoreReport', 'round_conflict')
        }
        if (existing?.state === 'ended' || (existing && existing.expiresAtMs <= asOfMs)) {
          return failure('SCORE_EXPIRED')
        }
        if (expectedRevision !== (existing?.revision ?? 0)) {
          return failure('CONFLICT')
        }
        if (existing?.state === 'published') {
          return { ok: true, data: existing }
        }
        const { nodeId, methodId, downloadBps, uploadBps, finishedAtMs } = report
        const pair = { nodeId, methodId }
        const sampleRevision = await nextSampleRevision(transaction, pair)
        if (!await transaction.reservePublication(ownerId, asOfMs)) {
          return failure('RATE_LIMITED')
        }
        if (prepared.data.newClaim) {
          await transaction.insertScoreClaim(prepared.data.newClaim)
        }
        const { expiresAtMs } = validated.data
        const record: RankRecord = {
          recordId,
          ownerId,
          expiresAtMs,
          revision: expectedRevision + 1,
          state: 'published',
          score: projectScore(report),
          publishedAtMs: asOfMs,
          sampleFromRevision: sampleRevision,
        }
        await transaction.putRecord(record)
        await transaction.insertSampleInterval({
          scoreKey: recordId,
          nodeId,
          methodId,
          downloadBps,
          uploadBps,
          finishedAtMs,
          fromRevision: sampleRevision,
          toRevision: openSampleRevision,
          purgeAtMs: expiresAtMs + rankingWindowMs,
        })
        await transaction.setSampleRevision(pair, sampleRevision)
        return { ok: true, data: record }
      })
    },

    async withdraw(input: unknown, mutation: CloudMutationV1 | undefined, ownerId: string): Promise<RankingResult<RankStatusData>> {
      if (!isInputObject(input) || !hasOnlyKeys(input, ['recordId', 'expectedRevision'])
        || !isRecordId(input.recordId) || !isNonNegativeInteger(input.expectedRevision)) {
        return failure('BAD_REQUEST', 'input', 'invalid_withdraw_input')
      }
      const { recordId, expectedRevision } = input
      return mutate('ranking.withdraw', ownerId, recordId, mutation, [expectedRevision], async (transaction, asOfMs) => {
        const record = await transaction.getRecord(recordId)
        if (!record || record.ownerId !== ownerId) {
          return failure('NOT_FOUND')
        }
        if (record.state !== 'published' || record.expiresAtMs <= asOfMs) {
          return { ok: true, data: record }
        }
        if (record.revision !== expectedRevision) {
          return failure('CONFLICT')
        }
        const { nodeId, methodId } = record.score
        const pair = { nodeId, methodId }
        const sampleRevision = await nextSampleRevision(transaction, pair)
        const { ownerId: recordOwner, expiresAtMs, revision } = record
        const withdrawn: RankRecord = { recordId, ownerId: recordOwner, expiresAtMs, revision: revision + 1, state: 'withdrawn' }
        await transaction.putRecord(withdrawn)
        await transaction.closeSampleInterval(recordId, record.sampleFromRevision, sampleRevision)
        await transaction.setSampleRevision(pair, sampleRevision)
        return { ok: true, data: withdrawn }
      })
    },
  }
}
