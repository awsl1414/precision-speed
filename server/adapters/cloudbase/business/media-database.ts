import { setTimeout } from 'node:timers/promises'

export type MediaCollection = 'media_uploads' | 'media_assets' | 'media_objects' | 'image_grants'
export type MediaProofCollection = 'posts' | 'sessions' | 'maintainers' | 'reports' | 'report_cases'
type Document = Record<string, unknown>
interface ReadDocument { get: () => Promise<{ data: unknown }> }

export interface MediaCloudbaseCollections {
  collection: {
    (name: MediaProofCollection): { doc: (id: string) => ReadDocument }
    (name: MediaCollection): {
      doc: (id: string) => ReadDocument & {
        set: (options: { data: Document }) => Promise<{ _id: string, stats: { updated: number } }>
        remove: () => Promise<{ stats: { removed: number } }>
      }
      add: (options: { data: Document & { _id: string } }) => Promise<{ _id: string }>
    }
  }
}

interface Query {
  orderBy: (field: string, direction: 'asc') => Query
  field: (projection: Record<string, boolean>) => Query
  limit: (count: number) => Query
  get: () => Promise<{ data: unknown }>
}

export interface MediaCloudbaseQueries {
  collection: (name: MediaCollection) => { where: (filter: Document) => Query }
  command: { gte: (value: number) => unknown, lte: (value: number) => unknown, and: (filters: unknown[]) => unknown }
}

export type MediaCloudbaseRunner = <T>(work: (transaction: MediaCloudbaseCollections) => Promise<T>) => Promise<T>

export function cloudbaseMediaRunner<Collections, Adapted>(
  getDatabase: () => { runTransaction: <T>(work: (transaction: Collections) => Promise<T>, retries: number) => Promise<T> },
  adapt: (transaction: Collections) => Adapted,
): <T>(work: (transaction: Adapted) => Promise<T>) => Promise<T> {
  return async (work) => {
    for (let attempt = 0; ; attempt++) {
      let documentConflict = false
      try {
        return await getDatabase().runTransaction(async (transaction) => {
          try {
            return await work(adapt(transaction))
          }
          catch (error) {
            // 微信 SDK 文档错误可能折叠冲突码。仅在回调失败并经 SDK 回滚后用此兼容判断，避免重放结果未知的提交。
            documentConflict = typeof error === 'object' && error !== null && 'errCode' in error && error.errCode === -501001
            throw error
          }
        }, 0)
      }
      catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        if (attempt >= 3 || (!documentConflict && code !== 'DATABASE_TRANSACTION_CONFLICT' && code !== 'DATABASE_DUPLICATE_WRITE')) {
          throw error
        }
        await setTimeout(25 * 2 ** attempt)
      }
    }
  }
}

interface NodeCloudbaseCollections {
  collection: (name: MediaProofCollection | MediaCollection) => {
    doc: (id: string) => {
      get: () => Promise<{ data: unknown }>
      set: (data: Document) => Promise<{ updated: number }>
      remove: () => Promise<{ deleted: number }>
    }
    add: (data: Document) => Promise<{ id: string }>
  }
}

export function nodeResult<T extends object>(result: T): T {
  if ('code' in result && result.code) {
    throw result
  }
  return result
}

export function nodeCloudbaseMediaCollections(transaction: NodeCloudbaseCollections): MediaCloudbaseCollections {
  return {
    collection(name: MediaProofCollection | MediaCollection) {
      const collection = transaction.collection(name)
      return {
        doc(id: string) {
          const document = collection.doc(id)
          return {
            get: async () => nodeResult(await document.get()),
            async set({ data }: { data: Document }) {
              const { updated } = nodeResult(await document.set(data))
              return { _id: id, stats: { updated } }
            },
            async remove() {
              const { deleted } = nodeResult(await document.remove())
              return { stats: { removed: deleted } }
            },
          }
        },
        async add({ data }: { data: Document }) {
          const { id } = nodeResult(await collection.add(data))
          return { _id: id }
        },
      }
    },
  }
}
