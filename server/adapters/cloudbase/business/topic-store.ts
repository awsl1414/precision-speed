import type { TopicLink, TopicLinkPage, TopicNameProbe, TopicReadStore, TopicRecord, TopicTransaction } from '../../../modules/community-topics/index.ts'
import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from './community-store.ts'
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { validateTopicName } from '../../../../shared/community/topic-name.ts'
import { topicIdFor, topicLinkIdFor } from '../../../modules/community-topics/index.ts'
import { createCloudbaseCommunityStore } from './community-store.ts'

type TopicCollection = 'topics' | 'topic_links'
type Document = Record<string, unknown>
type CommunityCollection = ReturnType<CommunityCloudbaseCollections['collection']>
type CloudbaseQuery = ReturnType<ReturnType<CommunityCloudbaseDatabase['collection']>['where']>
type Command = CommunityCloudbaseDatabase['command']

interface TopicCloudbaseCollection extends Pick<CommunityCollection, 'add'> {
  doc: (id: string) => Pick<ReturnType<CommunityCollection['doc']>, 'get'> & {
    update: (options: { data: Document }) => Promise<{ stats: { updated: number } }>
    remove: () => Promise<{ stats: { removed: number } }>
  }
}

export interface TopicCloudbaseCollections {
  collection: (name: TopicCollection) => TopicCloudbaseCollection
}

export interface TopicCloudbaseDatabase extends TopicCloudbaseCollections {
  collection: (name: TopicCollection) => TopicCloudbaseCollection & { where: (filter: unknown) => CloudbaseQuery }
  command: Command
}

const pointReadBatchSize = 20
const queryPageSize = 100
const maxSearchCandidates = 400
const maxTopicPostCandidates = 250

function invalidData(): never {
  throw new Error('话题集合返回了无效记录或查询结果')
}

function document(value: unknown): Document {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Document : invalidData()
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value) ? value : invalidData()
}

function integer(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : invalidData()
}

function compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

async function readDocument(database: TopicCloudbaseCollections, name: TopicCollection, id: string): Promise<Document | null> {
  const { data } = await database.collection(name).doc(id).get()
  if (data === null) {
    return null
  }
  const row = document(data)
  return row._id === id ? row : invalidData()
}

function topicKey(row: Document) {
  const topicId = text(row._id)
  const normalizedName = text(row.normalizedName)
  return topicIdFor(normalizedName) === topicId ? { topicId, normalizedName } : invalidData()
}

function readTopic(row: Document): TopicRecord {
  const key = topicKey(row)
  const name = validateTopicName(row.name)
  const publicPostCount = integer(row.publicPostCount)
  const discoverable = publicPostCount > 0
  if (!name.ok || name.displayName !== row.name || name.normalizedName !== key.normalizedName || row.discoverable !== discoverable) {
    invalidData()
  }
  return { ...key, name: name.displayName, discoverable, publicPostCount }
}

function readLink(row: Document): TopicLink {
  const topicId = text(row.topicId)
  const postId = text(row.postId)
  const publishedAtMs = integer(row.publishedAtMs)
  if (topicId.length !== 64 || /[^a-f0-9]/u.test(topicId) || row._id !== topicLinkIdFor(topicId, postId)) {
    invalidData()
  }
  return { topicId, postId, publishedAtMs }
}

async function readPoints<Result>(ids: readonly string[], get: (id: string) => Promise<Result | null>): Promise<Map<string, Result>> {
  const distinct = [...new Set(ids)]
  const results = new Map<string, Result>()
  for (let start = 0; start < distinct.length; start += pointReadBatchSize) {
    await Promise.all(distinct.slice(start, start + pointReadBatchSize).map(async (id) => {
      const row = await get(id)
      if (row !== null) {
        results.set(id, row)
      }
    }))
  }
  return results
}

async function queryRows(query: CloudbaseQuery, limit: number): Promise<Document[]> {
  const { data } = await query.limit(limit).get()
  return Array.isArray(data) && data.length <= limit ? data.map(document) : invalidData()
}

function prefixUpperBound(prefix: string): string | undefined {
  // UTF-8 字节序与 Unicode 标量顺序一致。上界需要是可编码的字符串，避免数据库把代理码位转为替换字符。
  const characters = [...prefix]
  while (characters.length > 0) {
    const point = characters.pop()?.codePointAt(0) ?? 0
    if (point < 0x10FFFF) {
      return characters.join('') + String.fromCodePoint(point === 0xD7FF ? 0xE000 : point + 1)
    }
  }
}

async function probeNames(
  database: TopicCloudbaseDatabase,
  { match, normalizedQuery, limit, maxExamined }: TopicNameProbe,
): ReturnType<TopicReadStore['probeTopicNames']> {
  const command = database.command
  const query = text(normalizedQuery)
  let remaining = integer(maxExamined, 1, maxSearchCandidates)
  integer(limit, 1, maxSearchCandidates)
  const prefix = match === 'prefix'
  const upperBound = prefix ? prefixUpperBound(query) : undefined
  const base: unknown[] = [{ discoverable: true }]
  if (prefix) {
    base.push({ normalizedName: command.gt(query) })
    if (upperBound !== undefined) {
      base.push({ normalizedName: command.lt(upperBound) })
    }
  }

  const topicIds: string[] = []
  let last: ReturnType<typeof topicKey> | undefined
  while (remaining > 0) {
    const where = last
      ? [...base, command.or([
          { normalizedName: command.gt(last.normalizedName) },
          { normalizedName: last.normalizedName, _id: command.gt(last.topicId) },
        ])]
      : base
    const pageSize = Math.min(queryPageSize, remaining, prefix ? limit + 1 - topicIds.length : remaining)
    const rows = await queryRows(database.collection('topics').where(command.and(where))
      .orderBy('normalizedName', 'asc').orderBy('_id', 'asc')
      .field({ _id: true, normalizedName: true, discoverable: true }), pageSize)
    for (const row of rows) {
      const key = topicKey(row)
      const { normalizedName, topicId } = key
      const order = last ? compare(normalizedName, last.normalizedName) || compare(topicId, last.topicId) : 1
      const startsWithQuery = normalizedName.startsWith(query)
      if (row.discoverable !== true || order <= 0 || (prefix && (!startsWithQuery || normalizedName === query))) {
        invalidData()
      }
      last = key
      if (prefix || (!startsWithQuery && normalizedName.includes(query))) {
        if (topicIds.length === limit) {
          return { status: 'ok', topicIds, hasMore: true }
        }
        topicIds.push(topicId)
      }
    }
    if (rows.length < pageSize) {
      return { status: 'ok', topicIds, hasMore: false }
    }
    remaining -= rows.length
  }
  return { status: 'budgetExceeded' }
}

function linkFilter(command: Command, asOfMs: number, topicId: string | undefined, last: TopicLink | null): unknown {
  const base = { publishedAtMs: command.lte(asOfMs), ...(topicId === undefined ? {} : { topicId }) }
  if (!last) {
    return base
  }
  const { publishedAtMs, postId } = last
  const older = { publishedAtMs: command.lt(publishedAtMs) }
  return command.and([base, command.or(topicId === undefined
    ? [older, { publishedAtMs, topicId: command.gt(last.topicId) }, { publishedAtMs, topicId: last.topicId, postId: command.gt(postId) }]
    : [older, { publishedAtMs, postId: command.lt(postId) }])])
}

function compareLinks(left: TopicLink, right: TopicLink, recent: boolean): number {
  return right.publishedAtMs - left.publishedAtMs
    || (recent ? compare(left.topicId, right.topicId) || compare(left.postId, right.postId) : compare(right.postId, left.postId))
}

async function scanLinks(
  database: TopicCloudbaseDatabase,
  { asOfMs, limit, after: previous }: { asOfMs: number, limit: number, after: TopicLink | null },
  topicId?: string,
): Promise<TopicLinkPage> {
  const recent = topicId === undefined
  integer(asOfMs)
  integer(limit, 1, recent ? maxSearchCandidates : maxTopicPostCandidates)
  const links: TopicLink[] = []
  let after = previous
  while (links.length <= limit) {
    const pageSize = Math.min(queryPageSize, limit + 1 - links.length)
    let query = database.collection('topic_links').where(linkFilter(database.command, asOfMs, topicId, after)).orderBy('publishedAtMs', 'desc')
    if (recent) {
      query = query.orderBy('topicId', 'asc')
    }
    const rows = await queryRows(query.orderBy('postId', recent ? 'asc' : 'desc')
      .field({ _id: true, topicId: true, postId: true, publishedAtMs: true }), pageSize)
    for (const row of rows) {
      const link = readLink(row)
      if ((!recent && link.topicId !== topicId) || link.publishedAtMs > asOfMs || (after && compareLinks(link, after, recent) <= 0)) {
        invalidData()
      }
      links.push(link)
      after = link
    }
    if (rows.length < pageSize) {
      break
    }
  }
  return { links: links.slice(0, limit), hasMore: links.length > limit }
}

export function createCloudbaseTopicStore(getDatabase: () => TopicCloudbaseDatabase & CommunityCloudbaseDatabase): TopicReadStore {
  const { getPost } = createCloudbaseCommunityStore(getDatabase)
  async function getTopic(id: string) {
    const row = await readDocument(getDatabase(), 'topics', id)
    return row && readTopic(row)
  }
  return {
    getTopic,
    getTopics: ids => readPoints(ids, getTopic),
    getPosts: ids => readPoints(ids, getPost),
    probeTopicNames: query => probeNames(getDatabase(), query),
    scanRecentTopicLinks: query => scanLinks(getDatabase(), query),
    scanTopicLinks: ({ topicId, asOfMs, limit, after }) => scanLinks(getDatabase(), {
      asOfMs,
      limit,
      after: after && { topicId, publishedAtMs: after[0], postId: after[1] },
    }, topicId),
  }
}

export function cloudbaseTopicTransaction(transaction: TopicCloudbaseCollections): TopicTransaction {
  const observed = new Map<string, boolean>()

  async function read(name: TopicCollection, id: string) {
    const row = await readDocument(transaction, name, id)
    observed.set(`${name}/${id}`, row !== null)
    return row
  }

  async function put(name: TopicCollection, id: string, data: Document) {
    const key = `${name}/${id}`
    const exists = observed.get(key) ?? ((await read(name, id)) !== null)
    const collection = transaction.collection(name)
    if (!exists) {
      // 主键唯一约束把并发空键创建转为冲突，事务重试后才能沿用首个提交的显示名。
      const { _id } = await collection.add({ data: { ...data, _id: id } })
      if (_id !== id) {
        invalidData()
      }
    }
    else {
      const { stats } = await collection.doc(id).update({ data })
      if (stats.updated !== 1 && !(stats.updated === 0 && isDeepStrictEqual(await read(name, id), { ...data, _id: id }))) {
        invalidData()
      }
    }
    observed.set(key, true)
  }

  return {
    async getTopic(topicId) {
      const row = await read('topics', topicId)
      return row && readTopic(row)
    },
    async getTopicLink(topicId, postId) {
      const row = await read('topic_links', topicLinkIdFor(topicId, postId))
      if (!row) {
        return null
      }
      const link = readLink(row)
      return link.topicId === topicId && link.postId === postId ? link : invalidData()
    },
    putTopic(topic) {
      const { topicId, ...fields } = topic
      const data = { ...fields, _id: topicId }
      readTopic(data)
      return put('topics', topicId, fields)
    },
    putTopicLink(link) {
      const id = topicLinkIdFor(link.topicId, link.postId)
      readLink({ ...link, _id: id })
      return put('topic_links', id, { ...link })
    },
    async deleteTopicLink(topicId, postId) {
      const id = topicLinkIdFor(topicId, postId)
      const key = `topic_links/${id}`
      if (observed.get(key) ?? ((await read('topic_links', id)) !== null)) {
        const { stats } = await transaction.collection('topic_links').doc(id).remove()
        if (stats.removed !== 1) {
          invalidData()
        }
        observed.set(key, false)
      }
    },
  }
}
