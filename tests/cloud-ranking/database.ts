import type { RankingCloudbaseCollections, RankingCloudbaseDatabase } from '../../server/adapters/cloudbase/business/ranking-store.ts'
import assert from 'node:assert/strict'

type Name = Parameters<RankingCloudbaseCollections['collection']>[0]
type Document = Record<string, unknown> & { _id: string }
type Query = ReturnType<ReturnType<RankingCloudbaseDatabase['collection']>['where']>
type Aggregate = ReturnType<ReturnType<RankingCloudbaseDatabase['collection']>['aggregate']>
type Comparison = 'lt' | 'lte' | 'gt' | 'neq' | 'in'
type Comparable = string | number
type Predicate = (row: Document) => boolean

function operator(kind: Comparison, target: Comparable | string[]) {
  return { kind, target }
}

function predicate(filter: unknown): Predicate {
  if (typeof filter === 'function') {
    return filter as Predicate
  }
  return row => Object.entries(filter as Record<string, unknown>).every(([key, condition]) => {
    const value = row[key] as Comparable
    if (typeof condition !== 'object' || condition === null) {
      return value === condition
    }
    const { kind, target } = condition as { kind: Comparison, target: Comparable }
    switch (kind) {
      case 'lt': return value < target
      case 'lte': return value <= target
      case 'gt': return value > target
      case 'neq': return value !== target
      case 'in': return (target as unknown as string[]).includes(String(value))
    }
    return assert.fail('未知查询条件')
  })
}

function decodeDoubles(data: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    typeof value === 'object' && value !== null && '$numberDouble' in value ? Number(value.$numberDouble) : value,
  ]))
}

function calculate(expression: unknown, row: Document): unknown {
  if (typeof expression === 'string' && expression.startsWith('$')) {
    return row[expression.slice(1)]
  }
  if (!expression || typeof expression !== 'object') {
    return expression
  }
  if ('$lt' in expression) {
    const [left, right] = expression.$lt as unknown[]
    return (calculate(left, row) as number) < (calculate(right, row) as number)
  }
  assert.ok('$cond' in expression)
  const [condition, yes, no] = expression.$cond as unknown[]
  return calculate(calculate(condition, row) ? yes : no, row)
}

export function fakeCloudbase() {
  const documents = new Map<string, Document>()
  const reads: { collection: Name, limit: number, sorted: boolean }[] = []
  const writes: { collection: Name, data: Record<string, unknown> }[] = []
  const hooks: {
    afterWrite?: (collection: Name) => void
    afterCommit?: () => void
    beforeQuery?: (name: Name) => void
  } = {}
  const calls = { transactions: 0, conflicts: 0, commits: 0, aggregates: 0 }

  function collectionRows(name: Name) {
    return [...documents].filter(([key]) => key.startsWith(`${name}/`)).map(([, data]) => data)
  }

  const database: RankingCloudbaseDatabase = {
    command: {
      lt: value => operator('lt', value),
      lte: value => operator('lte', value),
      gt: value => operator('gt', value),
      neq: value => operator('neq', value),
      in: values => operator('in', values),
      and: filters => (row: Document) => filters.every(filter => predicate(filter)(row)),
      or: filters => (row: Document) => filters.some(filter => predicate(filter)(row)),
    },
    collection(name) {
      return {
        doc(id) {
          return {
            async get() { return { data: documents.get(`${name}/${id}`) ?? null } },
            async set() { assert.fail('应在事务内写入') },
            async update() { assert.fail('应在事务内写入') },
          }
        },
        async add() { assert.fail('应在事务内写入') },
        where(filter) {
          const sort: string[] = []
          let fields: string[] | undefined
          let limit = 0
          const query: Query = {
            orderBy(field, direction) {
              assert.equal(direction, 'desc')
              sort.push(field)
              return query
            },
            field(projection) {
              fields = Object.keys(projection).filter(field => projection[field])
              return query
            },
            limit(count) {
              assert.ok(count > 0 && count <= 100)
              limit = count
              return query
            },
            async get() {
              assert.ok(limit)
              reads.push({ collection: name, limit, sorted: sort.length > 0 })
              hooks.beforeQuery?.(name)
              const matching = collectionRows(name).filter(predicate(filter)).sort((left, right) => {
                for (const field of sort) {
                  const a = left[field] as Comparable
                  const b = right[field] as Comparable
                  if (a !== b) {
                    return a > b ? -1 : 1
                  }
                }
                return 0
              }).slice(0, limit)
              const selectedFields = fields
              return { data: selectedFields ? matching.map(row => Object.fromEntries(selectedFields.map(field => [field, row[field]]))) : matching }
            },
          }
          return query
        },
        aggregate() {
          let condition: Predicate | undefined
          let limit = 0
          let grouping: Record<string, unknown> = {}
          const aggregate: Aggregate = {
            match(filter) {
              condition = predicate(filter)
              return aggregate
            },
            limit(count) {
              limit = count
              return aggregate
            },
            group(expression) {
              grouping = expression
              return aggregate
            },
            async end() {
              assert.ok(limit > 0 && condition)
              assert.equal(grouping._id, null)
              calls.aggregates++
              const rows = collectionRows(name).filter(condition).slice(0, limit)
              if (!rows.length) {
                return { list: [] }
              }
              const counts = Object.entries(grouping).filter(([key]) => key !== '_id').map(([key, expression]) => {
                const { $sum } = expression as { $sum: unknown }
                return [key, rows.reduce((sum, row) => sum + Number(calculate($sum, row)), 0)]
              })
              return { list: [{ _id: null, ...Object.fromEntries(counts) }] }
            },
          }
          return aggregate
        },
      }
    },
    async runTransaction(work, retries) {
      for (let attempt = 0; ; attempt++) {
        calls.transactions++
        const snapshot = new Map(documents)
        const readKeys = new Set<string>()
        const pending = new Map<string, Document>()
        function read(key: string) {
          readKeys.add(key)
          return pending.get(key) ?? snapshot.get(key)
        }
        function write(name: Name, key: string, id: string, data: Record<string, unknown>) {
          writes.push({ collection: name, data })
          pending.set(key, { ...decodeDoubles(data), _id: id })
          hooks.afterWrite?.(name)
        }
        const result = await work({
          collection(name) {
            return {
              doc(id) {
                const key = `${name}/${id}`
                return {
                  async get() { return { data: read(key) ?? null } },
                  async set({ data }) {
                    assert.ok(read(key))
                    write(name, key, id, data)
                    return { _id: id, stats: { updated: 1 } }
                  },
                  async update({ data }) {
                    const previous = read(key)
                    if (previous) {
                      write(name, key, id, { ...previous, ...data })
                    }
                    return { stats: { updated: previous ? 1 : 0 } }
                  },
                }
              },
              async add({ data }) {
                const id = data._id
                const key = `${name}/${id}`
                if (read(key)) {
                  throw Object.assign(new Error('duplicate primary key'), { code: 'DATABASE_DUPLICATE_WRITE' })
                }
                write(name, key, id, data)
                return { _id: id }
              },
            }
          },
        })
        if ([...readKeys].some(key => snapshot.get(key) !== documents.get(key))) {
          calls.conflicts++
          if (attempt >= retries) {
            throw Object.assign(new Error('transaction conflict'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
          }
          continue
        }
        for (const [key, value] of pending) {
          documents.set(key, value)
        }
        calls.commits++
        hooks.afterCommit?.()
        return result
      }
    },
  }
  return { database, documents, reads, writes, calls, hooks, collectionRows }
}
