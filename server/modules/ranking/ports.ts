import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { IdentityPort, TrustedIdentityContext } from '../identity/index.ts'
import type { ComparisonBasis, RankCompareData, RankingResult, RankingScope, RankListData, RankStatusData, SampleCounts, ScorePair, ScoreProjection, ScoreReportV1 } from './model.ts'
import type { ScoreCatalog } from './score.ts'

export interface RankingService {
  list: (context: TrustedIdentityContext, input: unknown, sessionToken?: string) => Promise<RankingResult<RankListData>>
  compare: (context: TrustedIdentityContext, input: unknown) => Promise<RankingResult<RankCompareData>>
  status: (context: TrustedIdentityContext, input: unknown, sessionToken?: string) => Promise<RankingResult<RankStatusData>>
  publish: (context: TrustedIdentityContext, input: unknown, mutation: CloudMutationV1 | undefined, sessionToken?: string) => Promise<RankingResult<RankStatusData>>
  withdraw: (context: TrustedIdentityContext, input: unknown, mutation: CloudMutationV1 | undefined, sessionToken?: string) => Promise<RankingResult<RankStatusData>>
  recalculateComparison: (originalReport: ScoreReportV1, basis: ComparisonBasis) => Promise<RankCompareData>
}

export interface RankingServiceOptions {
  scope: RankingScope
  catalog: ScoreCatalog
  store: RankingStore
  identity: Pick<IdentityPort, 'authenticate'>
  allowComparison: (context: TrustedIdentityContext, asOfMs: number) => Promise<boolean>
  cursorSigningKey: Uint8Array
  now?: () => number
}

export interface ScoreClaim {
  readonly scoreKey: string
  readonly ownerId: string
  readonly reportDigest: string
  readonly acceptedAtMs: number
}

export interface ScoreClaimTransaction {
  getScoreClaim: (scoreKey: string) => Promise<ScoreClaim | null>
  insertScoreClaim: (claim: ScoreClaim) => Promise<void>
}

interface RankRecordBase {
  readonly recordId: string
  readonly ownerId: string
  readonly expiresAtMs: number
  readonly revision: number
}

interface PublishedRankRecord extends RankRecordBase {
  readonly state: 'published'
  readonly score: ScoreProjection
  readonly publishedAtMs: number
  readonly sampleFromRevision: number
}

interface WithdrawnRankRecord extends RankRecordBase {
  readonly state: 'withdrawn'
}

interface EndedRankRecord extends RankRecordBase {
  readonly state: 'ended'
}

export type RankRecord = PublishedRankRecord | WithdrawnRankRecord | EndedRankRecord

export interface RankSortTuple {
  readonly finishedAtMs: number
  readonly publishedAtMs: number
  readonly recordId: string
}

export interface RankCandidate extends RankSortTuple {
  readonly revision: number
}

export interface RankScanQuery {
  readonly firstPageAsOfMs: number
  readonly after: RankSortTuple | null
  readonly limit: number
}

export interface RankScanPage {
  readonly candidates: readonly RankCandidate[]
  readonly hasMore: boolean
}

export interface SampleInterval extends ScorePair {
  readonly scoreKey: string
  readonly finishedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly fromRevision: number
  readonly toRevision: number
  readonly purgeAtMs: number
}

export interface SampleQuery extends ScorePair, ComparisonBasis {
  readonly finishedAfterMs: number
  readonly excludeScoreKey: string
  readonly downloadBps: number
  readonly uploadBps: number
}

export interface RankingMutationReceipt {
  readonly receiptKey: string
  readonly recordId: string
  readonly payloadDigest: string
  readonly purgeAtMs: number
}

export interface RankingTransaction extends ScoreClaimTransaction {
  getRecord: (recordId: string) => Promise<RankRecord | null>
  putRecord: (record: RankRecord) => Promise<void>
  getSampleRevision: (pair: ScorePair) => Promise<number>
  setSampleRevision: (pair: ScorePair, revision: number) => Promise<void>
  insertSampleInterval: (interval: SampleInterval) => Promise<void>
  closeSampleInterval: (scoreKey: string, fromRevision: number, toRevision: number) => Promise<void>
  getMutationReceipt: (receiptKey: string) => Promise<RankingMutationReceipt | null>
  insertMutationReceipt: (receipt: RankingMutationReceipt) => Promise<void>
  reservePublication: (ownerId: string, asOfMs: number) => Promise<boolean>
}

export interface RankingStore {
  getRecord: (recordId: string) => Promise<RankRecord | null>
  getRecords: (recordIds: readonly string[]) => Promise<ReadonlyMap<string, RankRecord>>
  getSampleRevision: (pair: ScorePair) => Promise<number>
  countSamples: (query: SampleQuery) => Promise<SampleCounts>
  scanRankCandidates: (query: RankScanQuery) => Promise<RankScanPage>
  transaction: <Data>(work: (transaction: RankingTransaction) => Promise<Data>) => Promise<Data>
}
