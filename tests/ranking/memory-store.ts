import type { RankingMutationReceipt, RankingStore, RankingTransaction, RankRecord, SampleInterval, ScoreClaim, ScorePair } from '../../server/modules/ranking/index.ts'
import { compareRankTuples, openSampleRevision, rankingWindowMs } from '../../server/modules/ranking/index.ts'

const pairKey = ({ nodeId, methodId }: ScorePair) => JSON.stringify([nodeId, methodId])
const intervalKey = (scoreKey: string, fromRevision: number) => JSON.stringify([scoreKey, fromRevision])

export function createMemoryRankingStore(publicationLimit = Infinity) {
  let state = {
    records: new Map<string, RankRecord>(),
    claims: new Map<string, ScoreClaim>(),
    clocks: new Map<string, number>(),
    intervals: new Map<string, SampleInterval>(),
    receipts: new Map<string, RankingMutationReceipt>(),
    quotas: new Map<string, number>(),
  }
  let queue = Promise.resolve()

  const store: RankingStore = {
    async getRecord(recordId) {
      return state.records.get(recordId) ?? null
    },

    async getRecords(recordIds) {
      const found = new Map<string, RankRecord>()
      for (const recordId of recordIds) {
        const record = state.records.get(recordId)
        if (record) {
          found.set(recordId, record)
        }
      }
      return found
    },

    async getSampleRevision(pair) {
      return state.clocks.get(pairKey(pair)) ?? 0
    },

    async countSamples(query) {
      let sampleCount = 0
      let downloadBelowCount = 0
      let uploadBelowCount = 0
      for (const sample of state.intervals.values()) {
        if (sample.nodeId !== query.nodeId || sample.methodId !== query.methodId || sample.scoreKey === query.excludeScoreKey
          || sample.finishedAtMs <= query.finishedAfterMs || sample.finishedAtMs > query.asOfMs
          || sample.fromRevision > query.sampleRevision || sample.toRevision <= query.sampleRevision) {
          continue
        }
        sampleCount += 1
        downloadBelowCount += Number(sample.downloadBps < query.downloadBps)
        uploadBelowCount += Number(sample.uploadBps < query.uploadBps)
      }
      return { sampleCount, downloadBelowCount, uploadBelowCount }
    },

    async scanRankCandidates({ firstPageAsOfMs, after, limit }) {
      const candidates = [...state.records.values()].flatMap((record) => {
        if (record.state !== 'published' || record.publishedAtMs > firstPageAsOfMs
          || record.score.finishedAtMs <= firstPageAsOfMs - rankingWindowMs || record.score.finishedAtMs > firstPageAsOfMs) {
          return []
        }
        const candidate = {
          recordId: record.recordId,
          finishedAtMs: record.score.finishedAtMs,
          publishedAtMs: record.publishedAtMs,
          revision: record.revision,
        }
        return !after || compareRankTuples(candidate, after) > 0 ? [candidate] : []
      }).sort(compareRankTuples)
      return { candidates: candidates.slice(0, limit), hasMore: candidates.length > limit }
    },

    transaction(work) {
      const result = queue.then(async () => {
        const draft = structuredClone(state)
        const transaction: RankingTransaction = {
          async getRecord(recordId) { return draft.records.get(recordId) ?? null },
          async putRecord(record) { draft.records.set(record.recordId, record) },
          async getScoreClaim(scoreKey) { return draft.claims.get(scoreKey) ?? null },
          async insertScoreClaim(claim) {
            if (draft.claims.has(claim.scoreKey)) {
              throw new Error('重复的轮次登记')
            }
            draft.claims.set(claim.scoreKey, claim)
          },
          async getSampleRevision(pair) { return draft.clocks.get(pairKey(pair)) ?? 0 },
          async setSampleRevision(pair, revision) { draft.clocks.set(pairKey(pair), revision) },
          async insertSampleInterval(interval) {
            const key = intervalKey(interval.scoreKey, interval.fromRevision)
            if (draft.intervals.has(key)) {
              throw new Error('重复的样本区间')
            }
            draft.intervals.set(key, interval)
          },
          async closeSampleInterval(scoreKey, fromRevision, toRevision) {
            const key = intervalKey(scoreKey, fromRevision)
            const current = draft.intervals.get(key)
            if (current?.toRevision !== openSampleRevision) {
              throw new Error('找不到开放样本区间')
            }
            draft.intervals.set(key, { ...current, toRevision })
          },
          async getMutationReceipt(receiptKey) { return draft.receipts.get(receiptKey) ?? null },
          async insertMutationReceipt(receipt) {
            if (draft.receipts.has(receipt.receiptKey)) {
              throw new Error('重复的幂等回执')
            }
            draft.receipts.set(receipt.receiptKey, receipt)
          },
          async reservePublication(ownerId) {
            const used = draft.quotas.get(ownerId) ?? 0
            if (used >= publicationLimit) {
              return false
            }
            draft.quotas.set(ownerId, used + 1)
            return true
          },
        }
        const value = await work(transaction)
        state = draft
        return value
      })
      queue = result.then(() => {}, () => {})
      return result
    },
  }
  return { store, inspect: () => structuredClone(state) }
}
