import type { ComparisonBasis, RankCompareData, RankingResult, RankListData, RankListItem, SampleCounts, ScoreReportV1 } from './model.ts'
import type { RankingServiceOptions, RankRecord, RankSortTuple } from './ports.ts'
import { createRankCursor, isRecordId } from './cursor.ts'
import { failure, hasOnlyKeys, isInputObject, isInRankingWindow, isNonNegativeInteger, openSampleRevision, rankingWindowMs } from './model.ts'
import { parseScoreReport, projectScore, scoreKeyFor } from './score.ts'

function percentile(below: number, count: number): number | null {
  return count < 20 ? null : Number(100n * BigInt(below) / BigInt(count))
}

export function summarizeComparison(report: ScoreReportV1, basis: ComparisonBasis, counts: SampleCounts): RankCompareData {
  const { nodeId, methodId } = report
  const { asOfMs, sampleRevision } = basis
  const { sampleCount, downloadBelowCount, uploadBelowCount } = counts
  if (![sampleCount, downloadBelowCount, uploadBelowCount].every(isNonNegativeInteger)
    || downloadBelowCount > sampleCount || uploadBelowCount > sampleCount) {
    throw new Error('排行样本聚合计数无效')
  }
  return {
    asOfMs,
    sampleRevision,
    nodeId,
    methodId,
    sampleCount,
    downloadBelowCount,
    uploadBelowCount,
    downloadPercentile: percentile(downloadBelowCount, sampleCount),
    uploadPercentile: percentile(uploadBelowCount, sampleCount),
  }
}

export function createRankingReads({ scope, catalog, store, cursorSigningKey }: RankingServiceOptions) {
  const cursorCodec = createRankCursor(scope, cursorSigningKey)

  function listItem(record: RankRecord | undefined, ownerId: string | null, asOfMs: number, firstPageAsOfMs: number, includeMineRevision = false): RankListItem | null {
    if (record?.state !== 'published' || record.publishedAtMs > firstPageAsOfMs || !isInRankingWindow(record.score.finishedAtMs, asOfMs)) {
      return null
    }
    const combination = catalog.getCombination(record.score)
    if (!combination) {
      return null
    }
    return {
      ...projectScore(record.score),
      recordId: record.recordId,
      nodeLabel: combination.nodeLabel,
      source: 'userShared',
      expiresAtMs: record.expiresAtMs,
      ...(record.ownerId === ownerId
        ? { mine: true, ...(includeMineRevision ? { mineRevision: record.revision } : {}) }
        : {}),
    }
  }

  return {
    async list(input: unknown, ownerId: string | null, asOfMs: number): Promise<RankingResult<RankListData>> {
      if (!isInputObject(input) || !hasOnlyKeys(input, ['cursor', 'limit', 'checkRecordIds', 'includeMineRevision'])) {
        return failure('BAD_REQUEST', 'input', 'invalid_list_input')
      }
      const { limit = 20, cursor, checkRecordIds = [], includeMineRevision } = input
      if (Object.hasOwn(input, 'includeMineRevision') && includeMineRevision !== true) {
        return failure('BAD_REQUEST', 'includeMineRevision', 'invalid_owner_projection')
      }
      if (!isNonNegativeInteger(limit) || limit < 1 || limit > 50) {
        return failure('BAD_REQUEST', 'limit', 'invalid_limit')
      }
      if (!Array.isArray(checkRecordIds) || checkRecordIds.length > 100 || !Array.from(checkRecordIds).every(isRecordId)) {
        return failure('BAD_REQUEST', 'checkRecordIds', 'invalid_record_ids')
      }
      let firstPageAsOfMs = asOfMs
      let after: RankSortTuple | null = null
      if (Object.hasOwn(input, 'cursor')) {
        const decoded = typeof cursor === 'string' ? cursorCodec.decode(cursor, ownerId, asOfMs) : null
        if (!decoded) {
          return failure('CURSOR_INVALID')
        }
        firstPageAsOfMs = decoded.firstPageAsOfMs
        after = decoded.after
      }
      const { candidates, hasMore } = await store.scanRankCandidates({ firstPageAsOfMs, after, limit: 5 * limit })
      const checkedIds = [...new Set<string>(checkRecordIds)]
      const readIds = [...new Set([...checkedIds, ...candidates.map(candidate => candidate.recordId)])]
      const records = readIds.length ? await store.getRecords(readIds) : new Map<string, RankRecord>()
      const unavailableRecordIds = checkedIds.filter(recordId => !listItem(records.get(recordId), ownerId, asOfMs, firstPageAsOfMs))

      const items: RankListItem[] = []
      let scanned = 0
      for (const candidate of candidates) {
        scanned += 1
        const record = records.get(candidate.recordId)
        if (record?.state !== 'published' || record.revision !== candidate.revision
          || record.publishedAtMs !== candidate.publishedAtMs || record.score.finishedAtMs !== candidate.finishedAtMs) {
          continue
        }
        const item = listItem(record, ownerId, asOfMs, firstPageAsOfMs, includeMineRevision === true)
        if (item) {
          items.push(item)
          if (items.length === limit) {
            break
          }
        }
      }
      const lastScanned = candidates[scanned - 1]
      const nextCursor = lastScanned && (hasMore || scanned < candidates.length) ? cursorCodec.encode(ownerId, firstPageAsOfMs, lastScanned) : null
      return { ok: true, data: { items, nextCursor, asOfMs, unavailableRecordIds } }
    },

    async compareAt(report: ScoreReportV1, basis: ComparisonBasis): Promise<RankCompareData> {
      const { asOfMs, sampleRevision } = basis
      if (!isNonNegativeInteger(sampleRevision) || sampleRevision >= openSampleRevision) {
        throw new Error('排行样本版本无效')
      }
      const { nodeId, methodId, roundId, downloadBps, uploadBps } = report
      const counts = await store.countSamples({
        asOfMs,
        sampleRevision,
        nodeId,
        methodId,
        downloadBps,
        uploadBps,
        finishedAfterMs: asOfMs - rankingWindowMs,
        excludeScoreKey: scoreKeyFor(scope, roundId),
      })
      return summarizeComparison(report, basis, counts)
    },
  }
}

export function parseRecalculationReport(input: ScoreReportV1, basis: ComparisonBasis, nowMs: number): ScoreReportV1 {
  const parsed = parseScoreReport(input)
  if (!parsed.ok || !isNonNegativeInteger(basis.asOfMs) || !isInRankingWindow(basis.asOfMs, nowMs)
    || !isInRankingWindow(parsed.data.finishedAtMs, basis.asOfMs)) {
    throw new Error('排行复算报告或时点无效，或已超出保证留存期限')
  }
  return parsed.data
}
