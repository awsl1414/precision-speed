import type {
  CommunityStore,
  CommunityTransaction,
  MutationReceipt,
  PostRecord,
  PublicationCandidates,
  PublicationScan,
  PublicationSortTuple,
  ReplyRecord,
  ReviewFailure,
} from '../../../modules/community/index.ts'
import { isDeepStrictEqual } from 'node:util'
import { readReviewPublication, readTopicApproval } from './community-review-records.ts'

type CollectionName = 'posts' | 'replies' | 'mutation_receipts'
type PublicationCollection = Exclude<CollectionName, 'mutation_receipts'>
type Document = Record<string, unknown>
type Direction = 'asc' | 'desc'

interface CloudbaseDocument {
  get: () => Promise<{ data: unknown }>
  set: (options: { data: Document }) => Promise<{ _id: string, stats: { updated: number } }>
}

interface CloudbaseQuery {
  orderBy: (field: string, direction: Direction) => CloudbaseQuery
  field: (projection: Record<string, boolean>) => CloudbaseQuery
  limit: (count: number) => CloudbaseQuery
  get: () => Promise<{ data: unknown }>
}

export interface CommunityCloudbaseCollections {
  collection: (name: CollectionName) => {
    doc: (id: string) => CloudbaseDocument
    add: (options: { data: Document & { _id: string } }) => Promise<{ _id: string }>
  }
}

export interface CommunityCloudbaseDatabase extends CommunityCloudbaseCollections {
  collection: (name: CollectionName) => ReturnType<CommunityCloudbaseCollections['collection']> & {
    where: (filter: unknown) => CloudbaseQuery
  }
  command: {
    lt: (value: number | string) => unknown
    gt: (value: number | string) => unknown
    lte: (value: number) => unknown
    and: (filters: unknown[]) => unknown
    or: (filters: unknown[]) => unknown
  }
  runTransaction: <T>(work: (transaction: CommunityCloudbaseCollections) => Promise<T>, retries: number) => Promise<T>
}

function invalidRecord(): never {
  throw new Error('社区集合返回了无效记录')
}

function record(value: unknown): Document {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalidRecord()
  }
  return value as Document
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

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : invalidRecord()
}

export function readCloudbaseReviewFailure(value: unknown): ReviewFailure {
  const { code, issues } = record(value)
  return {
    code: oneOf(code, 'CONTENT_REJECTED', 'REVIEW_UNAVAILABLE'),
    issues: list(issues).map((issue) => {
      const { field, reason, index } = record(issue)
      return { field: text(field), reason: text(reason), ...(index === undefined ? {} : { index: integer(index) }) }
    }),
  }
}

export function readCloudbasePost(id: string, data: Document): PostRecord {
  const state = oneOf(data.state, 'pending', 'published', 'rejected', 'reviewUnavailable', 'takenDown', 'deleted')
  return {
    postId: id,
    ownerId: text(data.ownerId),
    ...(data.draftId === undefined ? {} : { draftId: text(data.draftId) }),
    nickname: text(data.nickname),
    category: oneOf(data.category, 'networkExperience', 'broadbandPlan'),
    title: text(data.title),
    body: text(data.body),
    submittedAtMs: integer(data.submittedAtMs),
    revision: integer(data.revision, 1),
    replyCount: integer(data.replyCount),
    state,
    ...(state === 'published' || data.publishedAtMs !== undefined ? { publishedAtMs: integer(data.publishedAtMs) } : {}),
    ...(data.deletedAtMs === undefined ? {} : { deletedAtMs: integer(data.deletedAtMs) }),
    ...(data.reviewFailure === undefined ? {} : { reviewFailure: readCloudbaseReviewFailure(data.reviewFailure) }),
    ...(data.reviewSubmissionDigest === undefined ? {} : { reviewSubmissionDigest: text(data.reviewSubmissionDigest) }),
    ...(data.reviewTopicApproval === undefined ? {} : { reviewTopicApproval: readTopicApproval(data.reviewTopicApproval) }),
    ...(data.reviewPublication === undefined ? {} : { reviewPublication: readReviewPublication(data.reviewPublication) }),
    ...(data.imageIds === undefined ? {} : { imageIds: list(data.imageIds) }),
    ...(data.topics === undefined ? {} : { topics: list(data.topics) }),
    ...(data.topicSubmissionDigest === undefined ? {} : { topicSubmissionDigest: text(data.topicSubmissionDigest) }),
    ...(data.attachment === undefined ? {} : { attachment: data.attachment }),
    ...(data.confirmedScoreDigest === undefined ? {} : { confirmedScoreDigest: text(data.confirmedScoreDigest) }),
    ...(data.retryScoreReport === undefined ? {} : { retryScoreReport: data.retryScoreReport }),
  }
}

function readReply(id: string, data: Document): ReplyRecord {
  return {
    replyId: id,
    postId: text(data.postId),
    ownerId: text(data.ownerId),
    nickname: text(data.nickname),
    body: text(data.body),
    publishedAtMs: integer(data.publishedAtMs),
    state: oneOf(data.state, 'published', 'takenDown', 'deleted'),
    ...(data.deletedAtMs === undefined ? {} : { deletedAtMs: integer(data.deletedAtMs) }),
  }
}

function readReceipt(data: Document): MutationReceipt {
  const result = record(data.result)
  return {
    payloadDigest: text(data.payloadDigest),
    purgeAtMs: integer(data.purgeAtMs),
    result: Object.hasOwn(result, 'targetId')
      ? { targetId: text(result.targetId) }
      : { reviewFailure: readCloudbaseReviewFailure(result.reviewFailure) },
  }
}

async function documentData(document: CloudbaseDocument, id: string): Promise<Document | null> {
  const { data } = await document.get()
  if (data === null) {
    return null
  }
  const value = record(data)
  if (value._id !== id) {
    invalidRecord()
  }
  return value
}

function pointReader(read: (collection: CollectionName, id: string) => Promise<Document | null>) {
  return {
    async getPost(id: string) {
      const data = await read('posts', id)
      return data && readCloudbasePost(id, data)
    },
    async getReply(id: string) {
      const data = await read('replies', id)
      return data && readReply(id, data)
    },
  }
}

function isAfter([time, id]: PublicationSortTuple, [priorTime, priorId]: PublicationSortTuple, direction: Direction): boolean {
  if (direction === 'asc') {
    return time > priorTime || (time === priorTime && id > priorId)
  }
  return time < priorTime || (time === priorTime && id < priorId)
}

async function scan(
  database: CommunityCloudbaseDatabase,
  collection: PublicationCollection,
  filters: Document,
  { after, asOfMs, limit }: PublicationScan,
  direction: Direction,
): Promise<PublicationCandidates> {
  const command = database.command
  const rows: PublicationSortTuple[] = []
  const base = { ...filters, state: 'published', publishedAtMs: command.lte(asOfMs) }
  let last = after
  while (rows.length <= limit) {
    const pageSize = Math.min(100, limit + 1 - rows.length)
    let where: unknown = base
    if (last) {
      const [time, id] = last
      const strict = direction === 'asc' ? 'gt' : 'lt'
      where = command.and([base, command.or([
        { publishedAtMs: command[strict](time) },
        { publishedAtMs: time, _id: command[strict](id) },
      ])])
    }
    const { data } = await database
      .collection(collection)
      .where(where)
      .orderBy('publishedAtMs', direction)
      .orderBy('_id', direction)
      .field({ _id: true, publishedAtMs: true })
      .limit(pageSize)
      .get()
    const batch = list(data)
    if (batch.length > pageSize) {
      invalidRecord()
    }
    for (const entry of batch) {
      const { _id, publishedAtMs } = record(entry)
      const tuple: PublicationSortTuple = [integer(publishedAtMs), text(_id)]
      if (tuple[0] > asOfMs || (last && !isAfter(tuple, last, direction))) {
        invalidRecord()
      }
      rows.push(tuple)
      last = tuple
    }
    if (batch.length < pageSize) {
      break
    }
  }
  return { tuples: rows.slice(0, limit), hasMore: rows.length > limit }
}

export function createCloudbaseCommunityStore(getDatabase: () => CommunityCloudbaseDatabase): CommunityStore {
  return {
    ...pointReader((name, id) => documentData(getDatabase().collection(name).doc(id), id)),
    scanPosts: ({ category, ...window }) => scan(getDatabase(), 'posts', category === undefined ? {} : { category }, window, 'desc'),
    scanReplies: ({ postId, ...window }) => scan(getDatabase(), 'replies', { postId }, window, 'asc'),
  }
}

export function cloudbaseCommunityTransaction(transaction: CommunityCloudbaseCollections): CommunityTransaction {
  const observed = new Map<string, Document | null>()

  async function read(name: CollectionName, id: string) {
    const key = `${name}/${id}`
    const previous = observed.get(key)
    if (previous !== undefined) {
      return previous
    }
    const data = await documentData(transaction.collection(name).doc(id), id)
    observed.set(key, data)
    return data
  }

  async function put(name: CollectionName, id: string, data: Document) {
    const current = await read(name, id)
    const next = { ...data, _id: id }
    if (isDeepStrictEqual(current, next)) {
      return
    }
    const collection = transaction.collection(name)
    if (current === null) {
      // 利用主键唯一约束，使两个都读到空键的事务无法同时成功创建记录。
      const { _id } = await collection.add({ data: next })
      if (_id !== id) {
        invalidRecord()
      }
    }
    else {
      // 整文档替换会移除已失效的可选字段，例如重审通过后的 reviewFailure。
      const { _id, stats } = await collection.doc(id).set({ data })
      if (_id !== id || stats.updated !== 1) {
        invalidRecord()
      }
    }
    observed.set(`${name}/${id}`, next)
  }

  return {
    ...pointReader(read),
    async getReceipt(id) {
      const data = await read('mutation_receipts', id)
      return data && readReceipt(data)
    },
    putReceipt: (id, receipt) => put('mutation_receipts', id, { ...receipt }),
    putPost: ({ postId, ...post }) => put('posts', postId, post),
    putReply: ({ replyId, ...reply }) => put('replies', replyId, reply),
  }
}
