import type { TrustedIdentityContext } from '../identity/index.ts'
import type { RankingService, RankingServiceOptions } from './ports.ts'
import { failure, hasOnlyKeys, isId, isInputObject, isInRankingWindow, isNonNegativeInteger } from './model.ts'
import { createRankingMutations, mutationRetentionMs, statusAt } from './mutations.ts'
import { createRankingReads, parseRecalculationReport } from './reads.ts'
import { isCanonicalRoundId, scoreKeyFor, validateScoreReport } from './score.ts'

export { prepareScoreClaim } from './claim.ts'
export { compareRankTuples } from './cursor.ts'
export { openSampleRevision, rankingWindowMs } from './model.ts'
export type { ComparisonBasis, RankCompareData, RankingFailure, RankingResult, RankingScope, RankListData, RankListItem, RankStatusData, SampleCounts, ScoreNetworkType, ScorePair, ScoreProjection, ScoreReportV1 } from './model.ts'
export type { RankCandidate, RankingMutationReceipt, RankingService, RankingServiceOptions, RankingStore, RankingTransaction, RankRecord, RankScanPage, RankScanQuery, RankSortTuple, SampleInterval, SampleQuery, ScoreClaim, ScoreClaimTransaction } from './ports.ts'
export { summarizeComparison } from './reads.ts'
export { createScoreCatalog, scoreKeyFor, validateScoreReport } from './score.ts'
export type { ScoreCatalog, ScoreCombination, ValidatedScoreReport } from './score.ts'

export function createRankingService(options: RankingServiceOptions): RankingService {
  const { scope, catalog, store, identity, allowComparison, now = Date.now } = options
  if (!isId(scope.appId) || !isId(scope.environmentId)) {
    throw new Error('排行服务需要配置应用和云环境')
  }

  function readClock(): number {
    const asOfMs = now()
    if (!isNonNegativeInteger(asOfMs) || !Number.isSafeInteger(asOfMs + mutationRetentionMs)) {
      throw new Error('排行服务时钟无效')
    }
    return asOfMs
  }

  function matchesScope(context: TrustedIdentityContext): boolean {
    return context.appId === scope.appId && context.environmentId === scope.environmentId
  }

  async function authenticate(context: TrustedIdentityContext, sessionToken?: string): Promise<string | null> {
    if (sessionToken === undefined) {
      return null
    }
    const result = await identity.authenticate(context, sessionToken)
    return result.ok ? result.data.userId : null
  }

  const reads = createRankingReads(options)
  const mutations = createRankingMutations(options, readClock)

  return {
    async list(context, input, sessionToken) {
      if (!matchesScope(context)) {
        return failure('FORBIDDEN')
      }
      const ownerId = await authenticate(context, sessionToken)
      return reads.list(input, ownerId, readClock())
    },

    async compare(context, input) {
      if (!matchesScope(context)) {
        return failure('FORBIDDEN')
      }
      if (!isInputObject(input) || !hasOnlyKeys(input, ['scoreReport'])) {
        return failure('BAD_REQUEST', 'input', 'invalid_compare_input')
      }
      const asOfMs = readClock()
      const validated = validateScoreReport(input.scoreReport, catalog, asOfMs)
      if (!validated.ok) {
        return validated
      }
      const { report } = validated.data
      if (!isInRankingWindow(report.finishedAtMs, asOfMs)) {
        return failure('SCORE_EXPIRED')
      }
      if (!await allowComparison(context, asOfMs)) {
        return failure('RATE_LIMITED')
      }
      const { nodeId, methodId } = report
      const sampleRevision = await store.getSampleRevision({ nodeId, methodId })
      return { ok: true, data: await reads.compareAt(report, { asOfMs, sampleRevision }) }
    },

    async status(context, input, sessionToken) {
      if (!matchesScope(context)) {
        return failure('FORBIDDEN')
      }
      const ownerId = await authenticate(context, sessionToken)
      if (ownerId === null) {
        return failure('AUTH_REQUIRED')
      }
      if (!isInputObject(input) || !hasOnlyKeys(input, ['roundId']) || !isCanonicalRoundId(input.roundId)) {
        return failure('BAD_REQUEST', 'roundId', 'invalid_round_id')
      }
      const asOfMs = readClock()
      const record = await store.getRecord(scoreKeyFor(scope, input.roundId))
      return { ok: true, data: statusAt(record, ownerId, asOfMs) }
    },

    async publish(context, input, mutation, sessionToken) {
      if (!matchesScope(context)) {
        return failure('FORBIDDEN')
      }
      const ownerId = await authenticate(context, sessionToken)
      return ownerId === null ? failure('AUTH_REQUIRED') : mutations.publish(input, mutation, ownerId)
    },

    async withdraw(context, input, mutation, sessionToken) {
      if (!matchesScope(context)) {
        return failure('FORBIDDEN')
      }
      const ownerId = await authenticate(context, sessionToken)
      return ownerId === null ? failure('AUTH_REQUIRED') : mutations.withdraw(input, mutation, ownerId)
    },

    async recalculateComparison(originalReport, basis) {
      const report = parseRecalculationReport(originalReport, basis, readClock())
      const { nodeId, methodId } = report
      if (basis.sampleRevision > await store.getSampleRevision({ nodeId, methodId })) {
        throw new Error('排行复算版本尚未提交')
      }
      return reads.compareAt(report, basis)
    },
  }
}
