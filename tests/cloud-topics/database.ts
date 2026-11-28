import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from '../../server/adapters/cloudbase/business/community-store.ts'
import type { TopicCloudbaseCollections, TopicCloudbaseDatabase } from '../../server/adapters/cloudbase/business/topic-store.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'

type FixtureName = 'fixture_approvals' | 'fixture_effects'
type Name = Parameters<CommunityCloudbaseCollections['collection']>[0] | Parameters<TopicCloudbaseCollections['collection']>[0] | FixtureName
type Document = Record<string, unknown> & { _id: string }
type Direction = 'asc' | 'desc'
type Predicate = (data: Document) => boolean
type Transaction = CommunityCloudbaseCollections & TopicCloudbaseCollections & {
  collection: (name: FixtureName) => ReturnType<CommunityCloudbaseCollections['collection']>
}
type Database = Omit<CommunityCloudbaseDatabase, 'runTransaction'> & TopicCloudbaseDatabase & {
  runTransaction: <Result>(work: (transaction: Transaction) => Promise<Result>, retries: number) => Promise<Result>
}

function compare(left: unknown, right: unknown): number {
  if (typeof left === 'string' && typeof right === 'string') {
    return Buffer.compare(Buffer.from(left), Buffer.from(right))
  }
  return typeof left === 'number' && typeof right === 'number' ? left - right : Number.NaN
}

function matches(data: Document, filter: unknown): boolean {
  if (typeof filter === 'function') {
    return (filter as Predicate)(data)
  }
  return Object.entries(filter as Record<string, unknown>).every(([field, value]) =>
    typeof value === 'function' ? value(data[field]) : data[field] === value,
  )
}

export function topicDatabase() {
  const documents = new Map<string, Document>()
  const queries: { name: Name, limit: number, order: [string, Direction][], ids: string[] }[] = []
  const points: { name: Name, id: string, transactional: boolean }[] = []
  const calls = { attempts: 0, conflicts: 0, commits: 0, readConcurrency: 0, maxReadConcurrency: 0 }
  const hooks: {
    afterQuery?: (name: Name, rows: Document[]) => void
    beforeRead?: (entry: typeof points[number]) => void
    beforeCommit?: (written: ReadonlySet<string>) => void
  } = {}

  function seed(name: Name, id: string, record: Record<string, unknown>) {
    documents.set(`${name}/${id}`, structuredClone({ ...record, _id: id }))
  }

  function collections(snapshot: Map<string, Document>, touched?: Set<string>, written?: Set<string>) {
    return {
      collection(name: Name) {
        function read(id: string) {
          const key = `${name}/${id}`
          touched?.add(key)
          return snapshot.get(key)
        }

        function write(id: string, data: Document | null) {
          assert.ok(written, '应在事务内执行写入')
          const key = `${name}/${id}`
          written.add(key)
          if (data === null) {
            snapshot.delete(key)
          }
          else {
            snapshot.set(key, structuredClone(data))
          }
        }

        return {
          doc(id: string) {
            return {
              async get() {
                const entry = { name, id, transactional: written !== undefined }
                points.push(entry)
                calls.maxReadConcurrency = Math.max(calls.maxReadConcurrency, ++calls.readConcurrency)
                try {
                  await Promise.resolve()
                  hooks.beforeRead?.(entry)
                  return { data: structuredClone(read(id) ?? null) }
                }
                finally {
                  calls.readConcurrency--
                }
              },
              async set({ data }: { data: Record<string, unknown> }) {
                assert.ok(read(id))
                write(id, { ...data, _id: id })
                return { _id: id, stats: { updated: 1 } }
              },
              async update({ data }: { data: Record<string, unknown> }) {
                const previous = read(id)
                if (previous) {
                  write(id, { ...previous, ...data })
                }
                return { stats: { updated: previous ? 1 : 0 } }
              },
              async remove() {
                const previous = read(id)
                if (previous) {
                  write(id, null)
                }
                return { stats: { removed: previous ? 1 : 0 } }
              },
            }
          },
          async add({ data }: { data: Document }) {
            if (read(data._id)) {
              throw Object.assign(new Error('duplicate'), { code: 'DATABASE_DUPLICATE_WRITE' })
            }
            write(data._id, data)
            return { _id: data._id }
          },
          where(filter: unknown) {
            assert.equal(written, undefined)
            assert.ok(name === 'topics' || name === 'topic_links', '父帖应通过主键重读')
            const order: [string, Direction][] = []
            let projection: Record<string, boolean> = {}
            let limit = 0
            return {
              orderBy(field: string, direction: Direction) {
                order.push([field, direction])
                return this
              },
              field(value: Record<string, boolean>) {
                projection = value
                return this
              },
              limit(count: number) {
                assert.ok(count > 0 && count <= 100)
                limit = count
                return this
              },
              async get() {
                assert.ok(limit && order.length && projection._id)
                const rows = [...snapshot].filter(([key, row]) => key.startsWith(`${name}/`) && matches(row, filter)).map(([, row]) => row).sort((left, right) => {
                  for (const [field, direction] of order) {
                    const result = compare(left[field], right[field])
                    if (result) {
                      return direction === 'asc' ? result : -result
                    }
                  }
                  return 0
                }).slice(0, limit).map(row => Object.fromEntries(Object.entries(row).filter(([field]) => projection[field])) as Document)
                queries.push({ name, limit, order, ids: rows.map(row => row._id) })
                hooks.afterQuery?.(name, rows)
                return { data: rows }
              },
            }
          },
        }
      },
    }
  }

  const database: Database = {
    ...collections(documents),
    command: {
      lt: expected => (value: unknown) => compare(value, expected) < 0,
      lte: expected => (value: unknown) => compare(value, expected) <= 0,
      gt: expected => (value: unknown) => compare(value, expected) > 0,
      and: filters => (row: Document) => filters.every(filter => matches(row, filter)),
      or: filters => (row: Document) => filters.some(filter => matches(row, filter)),
    },
    async runTransaction(work, retries) {
      for (let attempt = 0; ; attempt++) {
        calls.attempts++
        const original = new Map(documents)
        const pending = new Map(original)
        const touched = new Set<string>()
        const written = new Set<string>()
        const result = await work(collections(pending, touched, written))
        hooks.beforeCommit?.(written)
        if ([...touched].some(key => original.get(key) !== documents.get(key))) {
          calls.conflicts++
          if (attempt === retries) {
            throw Object.assign(new Error('transaction conflict'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
          }
          continue
        }
        for (const key of written) {
          const next = pending.get(key)
          if (next) {
            documents.set(key, next)
          }
          else {
            documents.delete(key)
          }
        }
        calls.commits++
        return result
      }
    },
  }

  return { database, documents, hooks, points, queries, calls, seed }
}
