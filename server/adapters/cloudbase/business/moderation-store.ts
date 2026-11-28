import type { ReportTarget } from '../../../../shared/cloud/moderation.ts'
import type { CommunityTransaction, PostRecord, PublicationCandidates, PublicationScan, PublicationSortTuple } from '../../../modules/community/contracts.ts'
import type {
  ModerationReceipt,
  ModerationStore,
  ModerationTransaction,
  ReportCaseRecord,
  ReportCaseWriter,
  ReportRecord,
} from '../../../modules/moderation/index.ts'
import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from './community-store.ts'
import { createHash } from 'node:crypto'
import { closeReportCaseForAuthorDeletion, moderationCaseId } from '../../../modules/moderation/index.ts'
import { cloudbaseCommunityTransaction } from './community-store.ts'

type CollectionName = 'reports' | 'report_cases' | 'moderation_actions' | 'mutation_receipts' | 'work_items'
type Document = Record<string, unknown>
type Removal = Parameters<ModerationTransaction['stageTakeDownEffects']>[0]

interface CloudbaseCollection {
  doc: (id: string) => {
    get: () => Promise<{ data: unknown }>
    set: (options: { data: Document }) => Promise<{ _id: string, stats: { updated: number } }>
  }
  add: (options: { data: Document & { _id: string } }) => Promise<{ _id: string }>
}

export interface ModerationCloudbaseCollections {
  collection: (name: CollectionName) => CloudbaseCollection
}

export type ModerationCloudbaseTransaction = CommunityCloudbaseCollections & ModerationCloudbaseCollections
export type ModerationCloudbaseTransactionRunner<Collections extends ModerationCloudbaseTransaction>
  = <T>(work: (transaction: Collections) => Promise<T>) => Promise<T>

export type StageRelatedModerationEffects<Collections extends ModerationCloudbaseTransaction>
  = (transaction: Collections, removal: Removal, previousPost?: PostRecord) => Promise<void>

type Query = ReturnType<ReturnType<CommunityCloudbaseDatabase['collection']>['where']>

export interface ModerationCloudbaseDatabase extends ModerationCloudbaseCollections {
  collection: (name: CollectionName) => CloudbaseCollection & { where: (filter: unknown) => Query }
  command: Pick<CommunityCloudbaseDatabase['command'], 'lt' | 'lte' | 'and' | 'or'>
  runTransaction: <T>(work: (transaction: ModerationCloudbaseTransaction) => Promise<T>, retries: number) => Promise<T>
}

function invalidRecord(): never {
  throw new Error('举报集合返回了无效记录')
}

function record(value: unknown): Document {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Document : invalidRecord()
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalidRecord()
}

function integer(value: unknown, minimum = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : invalidRecord()
}

function oneOf<const Values extends readonly string[]>(value: unknown, ...values: Values): Values[number] {
  return values.find(candidate => candidate === value) ?? invalidRecord()
}

function readTarget(data: Document): ReportTarget {
  return { targetType: oneOf(data.targetType, 'post', 'reply'), targetId: text(data.targetId) }
}

async function readDocument(collections: ModerationCloudbaseCollections, name: CollectionName, id: string): Promise<Document | null> {
  const { data } = await collections.collection(name).doc(id).get()
  if (data === null) {
    return null
  }
  const document = record(data)
  return document._id === id ? document : invalidRecord()
}

function readCase(id: string, data: Document): ReportCaseRecord {
  const target = readTarget(data)
  if (moderationCaseId(target) !== id) {
    invalidRecord()
  }
  const shared = { ...target, preview: text(data.preview), targetRevision: integer(data.targetRevision, 1) }
  const state = oneOf(data.state, 'pending', 'processed')
  return state === 'pending'
    ? { ...shared, state }
    : {
        ...shared,
        state,
        outcome: oneOf(data.outcome, 'takenDown', 'targetRemoved'),
        processedAtMs: integer(data.processedAtMs),
        purgeAtMs: integer(data.purgeAtMs),
      }
}

function readReceipt(data: Document): ModerationReceipt {
  return {
    payloadDigest: text(data.payloadDigest),
    result: oneOf(data.result, 'submitted', 'duplicate', 'processed'),
    reportId: text(data.reportId),
    purgeAtMs: integer(data.purgeAtMs),
  }
}

function reportReader(getCollections: () => ModerationCloudbaseCollections): Pick<ModerationStore, 'getReport'> {
  return {
    async getReport(reportId): Promise<ReportRecord | null> {
      const data = await readDocument(getCollections(), 'reports', reportId)
      return data && {
        ...readTarget(data),
        reportId,
        reason: oneOf(data.reason, 'spam', 'personalInfo', 'inappropriate', 'other'),
        reporterId: text(data.reporterId),
        reportedAtMs: integer(data.reportedAtMs),
      }
    },
  }
}

async function insert(collections: ModerationCloudbaseCollections, name: CollectionName, id: string, data: Document) {
  const { _id } = await collections.collection(name).add({ data: { ...data, _id: id } })
  if (_id !== id) {
    invalidRecord()
  }
}

function cloudbaseReportCaseWriter(collections: ModerationCloudbaseCollections): ReportCaseWriter {
  const observed = new Map<string, boolean>()
  async function getCase(target: ReportTarget) {
    const id = moderationCaseId(target)
    const data = await readDocument(collections, 'report_cases', id)
    observed.set(id, data !== null)
    return data && readCase(id, data)
  }

  return {
    getCase,
    async putCase(entry) {
      const id = moderationCaseId(entry)
      const exists = observed.get(id) ?? (await getCase(entry) !== null)
      const data = { ...entry }
      if (!exists) {
        await insert(collections, 'report_cases', id, data)
      }
      else {
        const { _id, stats } = await collections.collection('report_cases').doc(id).set({ data })
        if (_id !== id || stats.updated !== 1) {
          invalidRecord()
        }
      }
      observed.set(id, true)
    },
  }
}

async function scanReports(database: ModerationCloudbaseDatabase, { after, asOfMs, limit }: PublicationScan): Promise<PublicationCandidates> {
  const { command } = database
  const tuples: PublicationSortTuple[] = []
  const base = { reportedAtMs: command.lte(asOfMs) }
  let last = after
  while (tuples.length <= limit) {
    const pageSize = Math.min(100, limit + 1 - tuples.length)
    let filter: unknown = base
    if (last) {
      const [time, id] = last
      filter = command.and([base, command.or([
        { reportedAtMs: command.lt(time) },
        { reportedAtMs: time, _id: command.lt(id) },
      ])])
    }
    const { data } = await database
      .collection('reports')
      .where(filter)
      .orderBy('reportedAtMs', 'desc')
      .orderBy('_id', 'desc')
      .field({ _id: true, reportedAtMs: true })
      .limit(pageSize)
      .get()
    if (!Array.isArray(data) || data.length > pageSize) {
      invalidRecord()
    }
    for (const row of data) {
      const { _id, reportedAtMs } = record(row)
      const time = integer(reportedAtMs)
      const id = text(_id)
      if (time > asOfMs || (last && (time > last[0] || (time === last[0] && id >= last[1])))) {
        invalidRecord()
      }
      last = [time, id]
      tuples.push(last)
    }
    if (data.length < pageSize) {
      break
    }
  }
  return { tuples: tuples.slice(0, limit), hasMore: tuples.length > limit }
}

export function createCloudbaseModerationStore(getDatabase: () => ModerationCloudbaseDatabase): ModerationStore {
  return {
    ...reportReader(getDatabase),
    async getCase(target) {
      const id = moderationCaseId(target)
      const data = await readDocument(getDatabase(), 'report_cases', id)
      return data && readCase(id, data)
    },
    scanReports: query => scanReports(getDatabase(), query),
  }
}

async function enqueueCleanup(collections: ModerationCloudbaseCollections, removal: Removal) {
  const { targetType, targetId, targetRevision: revision, processedAtMs, purgeAtMs } = removal
  const kind = 'moderation.cleanup'
  const entityId = moderationCaseId(removal)
  const attempt = 1
  const id = createHash('sha256').update(JSON.stringify(['work_item', kind, entityId, revision, attempt])).digest('hex')
  await insert(collections, 'work_items', id, {
    kind,
    entityId,
    targetType,
    targetId,
    revision,
    attempt,
    state: 'pending',
    nextRunAtMs: processedAtMs + 24 * 60 * 60 * 1000,
    processedAtMs,
    evidencePurgeAtMs: purgeAtMs,
  })
}

export function cloudbaseModerationTransaction<Collections extends ModerationCloudbaseTransaction>(
  transaction: Collections,
  stageRelatedEffects?: StageRelatedModerationEffects<Collections>,
): ModerationTransaction {
  return {
    ...cloudbaseCommunityTransaction(transaction),
    ...reportReader(() => transaction),
    ...cloudbaseReportCaseWriter(transaction),
    putReport: ({ reportId, ...entry }) => insert(transaction, 'reports', reportId, entry),
    putAction: ({ actionId, ...entry }) => insert(transaction, 'moderation_actions', actionId, entry),
    async getModerationReceipt(id) {
      const data = await readDocument(transaction, 'mutation_receipts', id)
      return data && readReceipt(data)
    },
    putModerationReceipt: (id, entry) => insert(transaction, 'mutation_receipts', id, { ...entry }),
    async stageTakeDownEffects(removal, previousPost) {
      await stageRelatedEffects?.(transaction, removal, previousPost)
      await enqueueCleanup(transaction, removal)
    },
  }
}

export function cloudbaseCommunityTransactionWithModeration(transaction: ModerationCloudbaseTransaction): CommunityTransaction {
  const community = cloudbaseCommunityTransaction(transaction)
  const cases = cloudbaseReportCaseWriter(transaction)
  return {
    ...community,
    async putPost(post) {
      if (post.state === 'deleted' && post.deletedAtMs !== undefined) {
        // 删除入口写入递增后的版本。案件保留的是删除前可核查的版本。
        await closeReportCaseForAuthorDeletion(cases, { targetType: 'post', targetId: post.postId }, post.revision - 1, post.deletedAtMs)
      }
      await community.putPost(post)
    },
    async putReply(reply) {
      if (reply.state === 'deleted' && reply.deletedAtMs !== undefined) {
        await closeReportCaseForAuthorDeletion(cases, { targetType: 'reply', targetId: reply.replyId }, 1, reply.deletedAtMs)
      }
      await community.putReply(reply)
    },
  }
}
