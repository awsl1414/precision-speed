import type { CloudbaseCollections, WechatBusinessCloud } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from '../../server/adapters/cloudbase/business/community-store.ts'
import type { MediaCloudbaseCollections, MediaCloudbaseQueries, MediaCollection } from '../../server/adapters/cloudbase/business/media-database.ts'
import type { ModerationCloudbaseCollections, ModerationCloudbaseTransaction } from '../../server/adapters/cloudbase/business/moderation-store.ts'
import type { TopicCloudbaseCollections } from '../../server/adapters/cloudbase/business/topic-store.ts'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'

type Collection = Parameters<CloudbaseCollections['collection'] | CommunityCloudbaseCollections['collection'] | ModerationCloudbaseCollections['collection'] | TopicCloudbaseCollections['collection']>[0] | MediaCollection
type Document = Record<string, unknown> & { _id: string }
type Database = ReturnType<WechatBusinessCloud['database']> & MediaCloudbaseQueries & MediaCloudbaseCollections & {
  runTransaction: <T>(work: (transaction: ModerationCloudbaseTransaction & MediaCloudbaseCollections) => Promise<T>, retries: number) => Promise<T>
}
type Direction = 'asc' | 'desc'
type Operation = 'get' | 'add' | 'set' | 'update' | 'remove'
type Predicate = (document: Document) => boolean

export const appId = 'wx-test-app'
export const environmentId = 'test-community'
export const contextA = { APPID: appId, ENV: environmentId, SOURCE: 'wx_client', OPENID: 'trusted-openid-a' }
export const contextB = { ...contextA, OPENID: 'trusted-openid-b' }
export const secret = 'private-app-secret'
export const initialTime = 1_850_000_000_000

function compare(a: unknown, b: unknown): number {
  if ((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string')) {
    return Number(a > b) - Number(a < b)
  }
  return 0
}

function matches(document: Document, filter: unknown): boolean {
  if (typeof filter === 'function') {
    return (filter as Predicate)(document)
  }
  return Object.entries(filter as Record<string, unknown>).every(([field, expected]) =>
    typeof expected === 'function' ? expected(document[field]) : document[field] === expected,
  )
}

export function cloudbaseFixture() {
  let context = contextA
  let records = new Map<string, Document>()
  let revision = 0
  let time = initialTime
  const transactionScope = new AsyncLocalStorage<boolean>()
  const scopes = { init: 0, database: 0, context: 0, transactions: 0, rollbacks: 0 }
  const operations: { collection: Collection, id: string, operation: Operation, transactional: boolean }[] = []
  const queries: { collection: Collection, limit: number, order: [string, Direction][], projection: Record<string, boolean>, filter: unknown }[] = []
  const hooks: {
    operation?: (operation: typeof operations[number]) => void
    projected?: (collection: Collection) => void
    beforeCommit?: (written: readonly string[]) => void
  } = {}
  const command: CommunityCloudbaseDatabase['command'] & MediaCloudbaseQueries['command'] = {
    lt: expected => (value: unknown) => compare(value, expected) < 0,
    gt: expected => (value: unknown) => compare(value, expected) > 0,
    lte: expected => (value: unknown) => typeof value === 'number' && value <= expected,
    gte: expected => (value: unknown) => typeof value === 'number' && value >= expected,
    and: filters => (value: Document) => filters.every(filter => matches(value, filter)),
    or: filters => (document: Document) => filters.some(filter => matches(document, filter)),
  }

  function collections(snapshot: Map<string, Document>, writes?: string[]) {
    return {
      collection(name: Collection) {
        function action(id: string, operation: Operation) {
          const entry = { collection: name, id, operation, transactional: writes !== undefined }
          operations.push(entry)
          hooks.operation?.(entry)
        }

        function write(id: string, value: Document) {
          assert.ok(writes)
          snapshot.set(`${name}/${id}`, structuredClone(value))
          writes.push(`${name}/${id}`)
        }

        return {
          doc(id: string) {
            const key = `${name}/${id}`
            return {
              async get() {
                action(id, 'get')
                return { data: structuredClone(snapshot.get(key) ?? null) }
              },
              async update({ data }: { data: Record<string, unknown> }) {
                action(id, 'update')
                const current = snapshot.get(key)
                assert.ok(current)
                write(id, { ...current, ...data })
                return { stats: { updated: 1 } }
              },
              async set({ data }: { data: Record<string, unknown> }) {
                action(id, 'set')
                assert.ok(snapshot.has(key))
                assert.equal(Object.hasOwn(data, '_id'), false)
                write(id, { ...data, _id: id })
                return { _id: id, stats: { updated: 1 } }
              },
              async remove() {
                action(id, 'remove')
                assert.ok(writes)
                const removed = Number(snapshot.delete(key))
                writes.push(key)
                return { stats: { removed } }
              },
            }
          },
          async add({ data }: { data: Document }) {
            action(data._id, 'add')
            if (snapshot.has(`${name}/${data._id}`)) {
              throw Object.assign(new Error('duplicate'), { code: 'DATABASE_DUPLICATE_WRITE' })
            }
            write(data._id, data)
            return { _id: data._id }
          },
          where(filter: unknown) {
            assert.equal(writes, undefined)
            const order: [string, Direction][] = []
            let limit = 0
            let projection: Record<string, boolean> = {}
            return {
              orderBy(field: string, direction: Direction) {
                order.push([field, direction])
                return this
              },
              limit(value: number) {
                assert.ok(value > 0 && value <= 100)
                limit = value
                return this
              },
              field(value: Record<string, boolean>) {
                projection = value
                return this
              },
              async get() {
                queries.push({ collection: name, limit, order, projection, filter })
                const rows = [...snapshot.entries()]
                  .filter(([key, document]) => key.startsWith(`${name}/`) && matches(document, filter))
                  .map(([, document]) => document)
                  .sort((a, b) => {
                    for (const [field, direction] of order) {
                      const difference = compare(a[field], b[field])
                      if (difference !== 0) {
                        return direction === 'asc' ? difference : -difference
                      }
                    }
                    return 0
                  })
                  .slice(0, limit)
                  .map(document => Object.fromEntries(Object.entries(document).filter(([key]) => projection[key])))
                hooks.projected?.(name)
                return { data: rows }
              },
            }
          },
        }
      },
    }
  }

  const database: Database = {
    command,
    collection: (name: Collection) => collections(records).collection(name),
    async runTransaction<T>(work: (transaction: ReturnType<typeof collections>) => Promise<T>, retries: number) {
      assert.equal(retries, 0)
      scopes.transactions++
      const version = revision
      const pending = new Map(records)
      const written: string[] = []
      try {
        const result = await transactionScope.run(true, () => work(collections(pending, written)))
        hooks.beforeCommit?.(written)
        if (revision !== version) {
          throw Object.assign(new Error('concurrent commit'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
        }
        if (written.length) {
          records = pending
          revision++
        }
        return result
      }
      catch (error) {
        scopes.rollbacks++
        throw error
      }
    },
  }

  const dynamicEnv = Symbol('current-environment')
  const cloud: WechatBusinessCloud = {
    DYNAMIC_CURRENT_ENV: dynamicEnv,
    init(options) {
      assert.deepEqual(options, { env: dynamicEnv })
      scopes.init++
    },
    database(options) {
      assert.deepEqual(options, { throwOnNotFound: false })
      scopes.database++
      return database
    },
    getWXContext() {
      scopes.context++
      return context
    },
  }

  return {
    cloud,
    database,
    hooks,
    operations,
    queries,
    scopes,
    inTransaction: () => transactionScope.getStore() === true,
    setContext(value: typeof contextA) { context = value },
    now: () => time,
    advance(ms: number) { time += ms },
    mutation: (requestId: string) => ({ requestId, startedAtMs: time }),
    get records() { return records },
  }
}
