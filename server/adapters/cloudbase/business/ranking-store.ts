import type { RankCandidate, RankingScope, RankingStore, RankingTransaction, RankRecord, RankScanQuery, SampleCounts, SampleQuery, ScoreClaimTransaction, ScoreNetworkType, ScorePair } from '../../../modules/ranking/index.ts'
import { createHash } from 'node:crypto'
import { compareRankTuples, openSampleRevision, rankingWindowMs } from '../../../modules/ranking/index.ts'

type RankingCollection = 'rank_records' | 'rank_clocks' | 'rank_intervals' | 'score_claims' | 'mutation_receipts' | 'rank_rate_limits'
type Document = Record<string, unknown>

interface CloudbaseDocument {
  get: () => Promise<{ data: unknown }>
  set: (options: { data: Document }) => Promise<{ _id: string, stats: { updated: number } }>
  update: (options: { data: Document }) => Promise<{ stats: { updated: number } }>
}

interface CloudbaseCollection {
  doc: (id: string) => CloudbaseDocument
  add: (options: { data: Document & { _id: string } }) => Promise<{ _id: string }>
}

interface CloudbaseQuery {
  orderBy: (field: string, direction: 'desc') => CloudbaseQuery
  field: (projection: Record<string, boolean>) => CloudbaseQuery
  limit: (count: number) => CloudbaseQuery
  get: () => Promise<{ data: unknown }>
}

interface CloudbaseAggregate {
  match: (filter: unknown) => CloudbaseAggregate
  limit: (count: number) => CloudbaseAggregate
  group: (expression: Document) => CloudbaseAggregate
  end: () => Promise<{ list: unknown }>
}

export interface RankingCloudbaseCollections {
  collection: (name: RankingCollection) => CloudbaseCollection
}

export interface RankingCloudbaseDatabase extends RankingCloudbaseCollections {
  collection: (name: RankingCollection) => CloudbaseCollection & {
    where: (filter: unknown) => CloudbaseQuery
    aggregate: () => CloudbaseAggregate
  }
  command: {
    lt: (value: number | string) => unknown
    lte: (value: number) => unknown
    gt: (value: number) => unknown
    neq: (value: string) => unknown
    in: (values: string[]) => unknown
    and: (filters: unknown[]) => unknown
    or: (filters: unknown[]) => unknown
  }
  runTransaction: <Data>(work: (transaction: RankingCloudbaseCollections) => Promise<Data>, retries: number) => Promise<Data>
}

export type RankingCloudbaseTransactionRunner = <Data>(work: (transaction: RankingCloudbaseCollections) => Promise<Data>) => Promise<Data>

export interface RankingRateLimit {
  readonly max: number
  readonly windowMs: number
}

const queryBatchSize = 100
const networkTypes: readonly ScoreNetworkType[] = ['wifi', '2g', '3g', '4g', '5g', 'unknown']

function invalidData(): never {
  throw new Error('排行数据库返回了无效记录')
}

function document(value: unknown): Document {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalidData()
  }
  return value as Document
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value ? value : invalidData()
}

function recordId(value: unknown): string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value) ? value : invalidData()
}

function integer(value: unknown, min = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : invalidData()
}

function number(value: unknown, min: number, max = Infinity): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : invalidData()
}

function rows(value: unknown, limit: number): readonly unknown[] {
  return Array.isArray(value) && value.length <= limit ? value : invalidData()
}

function readRecord(raw: Document): RankRecord {
  const { state } = raw
  const base = {
    recordId: recordId(raw._id),
    ownerId: text(raw.ownerId),
    expiresAtMs: integer(raw.expiresAtMs, 1),
    revision: integer(raw.revision, 1),
  }
  if (state === 'withdrawn' || state === 'ended') {
    return { ...base, state }
  }
  const networkType = networkTypes.find(type => type === raw.networkType)
  if (state !== 'published' || !networkType) {
    return invalidData()
  }
  return {
    ...base,
    state,
    publishedAtMs: integer(raw.publishedAtMs),
    sampleFromRevision: integer(raw.sampleFromRevision, 1),
    score: {
      nodeId: text(raw.nodeId),
      methodId: text(raw.methodId),
      finishedAtMs: integer(raw.finishedAtMs, 1),
      downloadBps: number(raw.downloadBps, Number.MIN_VALUE),
      uploadBps: number(raw.uploadBps, Number.MIN_VALUE),
      latencyMs: number(raw.latencyMs, 0, 30_000),
      networkType,
      ...(raw.deviceModel === undefined ? {} : { deviceModel: text(raw.deviceModel) }),
    },
  }
}

function double(value: number) {
  // 固定使用 EJSON Double，避免 SDK 将整数形态的速率或延迟编码为 Int 或 Long。
  return { $numberDouble: String(value) }
}

function recordDocument({ recordId: _recordId, ...record }: RankRecord): Document {
  if (record.state !== 'published') {
    return record
  }
  const { score, ...base } = record
  return {
    ...base,
    ...score,
    downloadBps: double(score.downloadBps),
    uploadBps: double(score.uploadBps),
    latencyMs: double(score.latencyMs),
  }
}

async function getDocument(collection: { doc: (id: string) => Pick<CloudbaseDocument, 'get'> }, id: string): Promise<Document | null> {
  const { data } = await collection.doc(id).get()
  if (data === null) {
    return null
  }
  const found = document(data)
  return found._id === id ? found : invalidData()
}

async function insertDocument(collection: Pick<CloudbaseCollection, 'add'>, id: string, data: Document) {
  const { _id } = await collection.add({ data: { ...data, _id: id } })
  if (_id !== id) {
    invalidData()
  }
}

async function replaceDocument(collection: CloudbaseCollection, id: string, data: Document, exists: boolean) {
  if (!exists) {
    // 使用主键唯一性约束，使并发读到空键的事务至多成功插入一次。
    return insertDocument(collection, id, data)
  }
  const { _id, stats } = await collection.doc(id).set({ data })
  if (_id !== id || (stats.updated !== 1 && stats.updated !== 0)) {
    invalidData()
  }
}

export function cloudbaseScoreClaimTransaction(
  transaction: { collection: (name: 'score_claims') => Pick<CloudbaseCollection, 'add'> & { doc: (id: string) => Pick<CloudbaseDocument, 'get'> } },
): ScoreClaimTransaction {
  const claims = transaction.collection('score_claims')
  return {
    async getScoreClaim(scoreKey) {
      const raw = await getDocument(claims, scoreKey)
      return raw && {
        scoreKey,
        ownerId: text(raw.ownerId),
        reportDigest: text(raw.reportDigest),
        acceptedAtMs: integer(raw.acceptedAtMs),
      }
    },
    async insertScoreClaim({ scoreKey, ...claim }) {
      await insertDocument(claims, scoreKey, claim)
    },
  }
}

function storageId(kind: 'clock' | 'interval' | 'rate', parts: readonly (string | number)[]) {
  return createHash('sha256').update(JSON.stringify([`precision.ranking.${kind}.v1`, ...parts])).digest('hex')
}

function clockId(scope: RankingScope, { nodeId, methodId }: ScorePair) {
  return storageId('clock', [scope.appId, scope.environmentId, nodeId, methodId])
}

function intervalId(scoreKey: string, fromRevision: number) {
  return storageId('interval', [scoreKey, fromRevision])
}

function pointReader(scope: RankingScope, read: (name: RankingCollection, id: string) => Promise<Document | null>) {
  return {
    async getRecord(id: string) {
      const data = await read('rank_records', id)
      return data && readRecord(data)
    },
    async getSampleRevision(pair: ScorePair) {
      const clock = await read('rank_clocks', clockId(scope, pair))
      if (!clock) {
        return 0
      }
      const revision = integer(clock.revision, 1)
      if (clock.nodeId !== pair.nodeId || clock.methodId !== pair.methodId || revision >= openSampleRevision) {
        return invalidData()
      }
      return revision
    },
  }
}

export async function reserveRankingQuota(
  transaction: RankingCloudbaseCollections,
  scope: RankingScope,
  category: 'publication' | 'comparison' | 'communityAttachment',
  actorKey: string,
  asOfMs: number,
  { max, windowMs }: RankingRateLimit,
): Promise<boolean> {
  const bucketStartMs = asOfMs - asOfMs % windowMs
  const purgeAtMs = bucketStartMs + windowMs * 2
  const id = storageId('rate', [scope.appId, scope.environmentId, category, actorKey, windowMs, bucketStartMs])
  const quotas = transaction.collection('rank_rate_limits')
  const previous = await getDocument(quotas, id)
  const used = previous ? integer(previous.used, 1) : 0
  if (used >= max) {
    return false
  }
  await replaceDocument(quotas, id, { used: used + 1, purgeAtMs }, previous !== null)
  return true
}

function rankingTransaction(
  transaction: RankingCloudbaseCollections,
  scope: RankingScope,
  publicationLimit: RankingRateLimit,
): RankingTransaction {
  const observed = new Map<string, boolean>()
  async function read(name: RankingCollection, id: string) {
    const raw = await getDocument(transaction.collection(name), id)
    observed.set(`${name}/${id}`, raw !== null)
    return raw
  }
  async function put(name: RankingCollection, id: string, data: Document) {
    const key = `${name}/${id}`
    const exists = observed.get(key) ?? ((await read(name, id)) !== null)
    await replaceDocument(transaction.collection(name), id, data, exists)
    observed.set(key, true)
  }

  return {
    ...pointReader(scope, read),
    ...cloudbaseScoreClaimTransaction(transaction),
    putRecord: record => put('rank_records', record.recordId, recordDocument(record)),
    setSampleRevision: (pair, revision) => put('rank_clocks', clockId(scope, pair), { ...pair, revision }),
    insertSampleInterval({ downloadBps, uploadBps, ...interval }) {
      return insertDocument(transaction.collection('rank_intervals'), intervalId(interval.scoreKey, interval.fromRevision), {
        ...interval,
        downloadBps: double(downloadBps),
        uploadBps: double(uploadBps),
      })
    },
    async closeSampleInterval(scoreKey, fromRevision, toRevision) {
      const id = intervalId(scoreKey, fromRevision)
      const intervals = transaction.collection('rank_intervals')
      const raw = await getDocument(intervals, id)
      if (raw?.scoreKey !== scoreKey || raw.fromRevision !== fromRevision || raw.toRevision !== openSampleRevision
        || !Number.isSafeInteger(toRevision) || toRevision <= fromRevision || toRevision >= openSampleRevision) {
        invalidData()
      }
      const { stats } = await intervals.doc(id).update({ data: { toRevision } })
      if (stats.updated !== 1) {
        invalidData()
      }
    },
    async getMutationReceipt(receiptKey) {
      const data = await read('mutation_receipts', receiptKey)
      return data && {
        receiptKey,
        recordId: recordId(data.recordId),
        payloadDigest: text(data.payloadDigest),
        purgeAtMs: integer(data.purgeAtMs),
      }
    },
    insertMutationReceipt: ({ receiptKey, ...receipt }) => insertDocument(transaction.collection('mutation_receipts'), receiptKey, receipt),
    reservePublication: (ownerId, asOfMs) => reserveRankingQuota(transaction, scope, 'publication', ownerId, asOfMs, publicationLimit),
  }
}

async function scanCandidates(database: RankingCloudbaseDatabase, { firstPageAsOfMs, after, limit }: RankScanQuery) {
  const command = database.command
  const earliest = firstPageAsOfMs - rankingWindowMs
  const base = command.and([
    { state: 'published', publishedAtMs: command.lte(firstPageAsOfMs), finishedAtMs: command.gt(earliest) },
    { finishedAtMs: command.lte(firstPageAsOfMs) },
  ])
  const candidates: RankCandidate[] = []
  let last = after
  while (candidates.length <= limit) {
    const batchSize = Math.min(queryBatchSize, limit + 1 - candidates.length)
    const filter = last
      ? command.and([base, command.or([
          { finishedAtMs: command.lt(last.finishedAtMs) },
          { finishedAtMs: last.finishedAtMs, publishedAtMs: command.lt(last.publishedAtMs) },
          { finishedAtMs: last.finishedAtMs, publishedAtMs: last.publishedAtMs, _id: command.lt(last.recordId) },
        ])])
      : base
    const records = database.collection('rank_records').where(filter)
    const sorted = records.orderBy('finishedAtMs', 'desc').orderBy('publishedAtMs', 'desc').orderBy('_id', 'desc')
    const keys = { _id: true, revision: true, finishedAtMs: true, publishedAtMs: true }
    const { data } = await sorted.field(keys).limit(batchSize).get()
    const batch = rows(data, batchSize)
    for (const row of batch) {
      const raw = document(row)
      const candidate = {
        recordId: recordId(raw._id),
        finishedAtMs: integer(raw.finishedAtMs, 1),
        publishedAtMs: integer(raw.publishedAtMs),
        revision: integer(raw.revision, 1),
      }
      if (candidate.finishedAtMs <= earliest || candidate.finishedAtMs > firstPageAsOfMs || candidate.publishedAtMs > firstPageAsOfMs
        || (last && compareRankTuples(last, candidate) >= 0)) {
        invalidData()
      }
      candidates.push(candidate)
      last = candidate
    }
    if (batch.length < batchSize) {
      break
    }
  }
  return { candidates: candidates.slice(0, limit), hasMore: candidates.length > limit }
}

async function countSamples(database: RankingCloudbaseDatabase, query: SampleQuery, maxSamples: number): Promise<SampleCounts> {
  const command = database.command
  const filter = command.and([
    {
      nodeId: query.nodeId,
      methodId: query.methodId,
      finishedAtMs: command.gt(query.finishedAfterMs),
      scoreKey: command.neq(query.excludeScoreKey),
      fromRevision: command.lte(query.sampleRevision),
      toRevision: command.gt(query.sampleRevision),
    },
    { finishedAtMs: command.lte(query.asOfMs) },
  ])
  const counts = {
    _id: null,
    sampleCount: { $sum: 1 },
    downloadBelowCount: { $sum: { $cond: [{ $lt: ['$downloadBps', query.downloadBps] }, 1, 0] } },
    uploadBelowCount: { $sum: { $cond: [{ $lt: ['$uploadBps', query.uploadBps] }, 1, 0] } },
  }
  const aggregate = database.collection('rank_intervals').aggregate()
  const { list } = await aggregate.match(filter).limit(maxSamples + 1).group(counts).end()
  const [result] = rows(list, 1)
  if (result === undefined) {
    return { sampleCount: 0, downloadBelowCount: 0, uploadBelowCount: 0 }
  }
  const raw = document(result)
  const sampleCount = integer(raw.sampleCount, 1)
  const downloadBelowCount = integer(raw.downloadBelowCount)
  const uploadBelowCount = integer(raw.uploadBelowCount)
  if (sampleCount > maxSamples) {
    throw new Error('排行样本聚合超过配置预算')
  }
  if (raw._id !== null || downloadBelowCount > sampleCount || uploadBelowCount > sampleCount) {
    return invalidData()
  }
  return { sampleCount, downloadBelowCount, uploadBelowCount }
}

export function createCloudbaseRankingStore({
  getDatabase,
  runTransaction,
  scope,
  publicationLimit,
  maxSamples,
}: {
  getDatabase: () => RankingCloudbaseDatabase
  runTransaction: RankingCloudbaseTransactionRunner
  scope: RankingScope
  publicationLimit: RankingRateLimit
  maxSamples: number
}): RankingStore {
  return {
    ...pointReader(scope, (name, id) => getDocument(getDatabase().collection(name), id)),
    async getRecords(recordIds) {
      const records = new Map<string, RankRecord>()
      const ids = [...new Set(recordIds)]
      for (let start = 0; start < ids.length; start += queryBatchSize) {
        const batch = ids.slice(start, start + queryBatchSize)
        const requested = new Set(batch)
        const database = getDatabase()
        const { data } = await database.collection('rank_records').where({ _id: database.command.in(batch) }).limit(batch.length).get()
        for (const row of rows(data, batch.length)) {
          const record = readRecord(document(row))
          if (!requested.delete(record.recordId)) {
            invalidData()
          }
          records.set(record.recordId, record)
        }
      }
      return records
    },
    scanRankCandidates: query => scanCandidates(getDatabase(), query),
    countSamples: query => countSamples(getDatabase(), query, maxSamples),
    transaction: work => runTransaction(transaction => work(rankingTransaction(transaction, scope, publicationLimit))),
  }
}
