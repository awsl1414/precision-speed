import type { NodeImageReviewCollections } from '../../server/adapters/cloudbase/media-maintenance/image-review-database.ts'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

type Row = Record<string, unknown> & { _id: string }
type Name = Parameters<NodeImageReviewCollections['collection']>[0]
type Predicate = (value: number) => boolean
interface Write { method: 'add' | 'set' | 'update' | 'remove', name: Name, id: string, data: Record<string, unknown> }

export function databaseFixture() {
  const live = new Map<string, Row>()
  const writes: Write[] = []
  const reads: { name: Name, id: string }[] = []
  const queries: { name: Name, filters: Record<string, unknown>, fields: string[], order: string[], limit: number }[] = []
  const hooks: {
    beforeCommit?: (changes: ReadonlyMap<string, Row | null>) => Promise<void>
    write?: (write: Write) => void
    read?: (name: Name, id: string) => void
    afterQuery?: (name: Name, filter: Record<string, unknown>, rows: Row[]) => Row[]
  } = {}
  let attempts = 0
  let conflicts = 0

  function seed(name: Name, id: string, data: Record<string, unknown>) {
    live.set(`${name}/${id}`, structuredClone({ ...data, _id: id }))
  }

  function begin() {
    attempts++
    const snapshot = new Map(live)
    const changes = new Map<string, Row | null>()
    const raw: NodeImageReviewCollections = {
      collection(name) {
        function write(method: Write['method'], id: string, data: Record<string, unknown>, next: Row | null) {
          const entry = { method, name, id, data }
          const key = `${name}/${id}`
          hooks.write?.(entry)
          if (name === 'posts' || name === 'work_items' || name === 'moderation_inbox' || name === 'moderation_traces') {
            assert.equal(changes.has(key), false, `同笔事务重复写入 ${key}`)
          }
          changes.set(key, next)
          writes.push(entry)
        }
        return {
          doc(id) {
            const previous = snapshot.get(`${name}/${id}`)
            return {
              async get() {
                reads.push({ name, id })
                hooks.read?.(name, id)
                return { data: structuredClone(previous ?? null) }
              },
              async set(data) {
                assert.ok(previous)
                assert.equal(Object.hasOwn(data, '_id'), false)
                const next = { ...data, _id: id }
                if (isDeepStrictEqual(next, previous)) {
                  return { updated: 0 }
                }
                write('set', id, data, next)
                return { updated: 1 }
              },
              async update(data) {
                assert.ok(previous)
                const next = { ...previous, ...data }
                if (isDeepStrictEqual(next, previous)) {
                  return { updated: 0 }
                }
                write('update', id, data, next)
                return { updated: 1 }
              },
              async remove() {
                assert.ok(previous)
                write('remove', id, {}, null)
                return { deleted: 1 }
              },
            }
          },
          async add(data) {
            const id = data._id
            assert.ok(typeof id === 'string')
            if (snapshot.has(`${name}/${id}`)) {
              throw Object.assign(new Error('duplicate'), { code: 'DATABASE_DUPLICATE_WRITE' })
            }
            write('add', id, data, { ...data, _id: id })
            return { id }
          },
        }
      },
    }
    return {
      raw,
      async commit() {
        await hooks.beforeCommit?.(changes)
        for (const key of changes.keys()) {
          if (snapshot.get(key) !== live.get(key)) {
            conflicts++
            throw Object.assign(new Error('write conflict'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
          }
        }
        for (const [key, data] of changes) {
          if (data === null) {
            live.delete(key)
          }
          else {
            live.set(key, structuredClone(data))
          }
        }
      },
    }
  }

  const database = {
    async runTransaction<T>(work: (raw: NodeImageReviewCollections) => Promise<T>, retries: number) {
      assert.equal(retries, 0)
      const transaction = begin()
      const result = await work(transaction.raw)
      await transaction.commit()
      return result
    },
    command: {
      gte: (minimum: number): Predicate => value => typeof value === 'number' && value >= minimum,
      lte: (maximum: number): Predicate => value => typeof value === 'number' && value <= maximum,
      and: (filters: unknown[]): Predicate => value => filters.every(filter => (filter as Predicate)(value)),
    },
    collection(name: Name) {
      return {
        where(filters: Record<string, unknown>) {
          const order: string[] = []
          let count = 0
          let fields: string[]
          const query = {
            orderBy(field: string, direction: 'asc') {
              assert.equal(direction, 'asc')
              order.push(field)
              return query
            },
            field(projection: Record<string, boolean>) {
              fields = Object.keys(projection)
              return query
            },
            limit(limit: number) {
              count = limit
              return query
            },
            async get() {
              queries.push({ name, filters, order, fields, limit: count })
              const rows = [...live.entries()]
                .filter(([key, row]) => key.startsWith(`${name}/`) && Object.entries(filters).every(([field, value]) =>
                  typeof value === 'function' ? value(row[field]) : row[field] === value,
                ))
                .map(([, row]) => row)
                .sort((left, right) => Number(left[order[0]]) - Number(right[order[0]]) || (left._id < right._id ? -1 : 1))
                .slice(0, count)
              return { data: (hooks.afterQuery?.(name, filters, rows) ?? rows).map(row => Object.fromEntries(fields.map(field => [field, row[field]]))) }
            },
          }
          return query
        },
      }
    },
  }

  return {
    database,
    begin,
    seed,
    live,
    writes,
    reads,
    queries,
    hooks,
    row: (name: Name, id: string) => live.get(`${name}/${id}`),
    attempts: () => attempts,
    conflicts: () => conflicts,
  }
}
