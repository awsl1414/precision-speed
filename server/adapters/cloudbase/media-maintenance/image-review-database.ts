import type { MediaCollection, MediaProofCollection } from '../business/media-database.ts'
import type { MediaDocument } from '../business/media-records.ts'
import { nodeResult } from '../business/media-database.ts'

export type ReviewCollection = 'work_items' | 'moderation_traces' | 'moderation_inbox'
type Collection = ReviewCollection | MediaCollection | MediaProofCollection | 'topics' | 'topic_links'
type Document = MediaDocument

interface PointRead {
  get: () => Promise<{ data: unknown }>
}

export interface CloudbaseImageReviewSubmissionCollections {
  collection: (name: 'work_items') => {
    doc: (id: string) => PointRead & {
      set: (options: { data: Document }) => Promise<{ _id: string, stats: { updated: number } }>
    }
    add: (options: { data: Document & { _id: string } }) => Promise<{ _id: string }>
  }
}

export interface NodeImageReviewCollections {
  collection: (name: Collection) => {
    doc: (id: string) => PointRead & {
      set: (data: Document) => Promise<{ updated: number }>
      update: (data: Document) => Promise<{ updated: number }>
      remove: () => Promise<{ deleted: number }>
    }
    add: (data: Document) => Promise<{ id: string }>
  }
}

interface ReviewQuery {
  orderBy: (field: string, direction: 'asc') => ReviewQuery
  field: (projection: Record<string, boolean>) => ReviewQuery
  limit: (count: number) => ReviewQuery
  get: () => Promise<{ data: unknown }>
}

export interface CloudbaseImageReviewDatabase {
  collection: (name: ReviewCollection) => { where: (filter: Document) => ReviewQuery }
  command: { gte: (value: number) => unknown, lte: (value: number) => unknown, and: (filters: unknown[]) => unknown }
  runTransaction: <T>(work: (transaction: NodeImageReviewCollections) => Promise<T>, retries: number) => Promise<T>
}

export async function getReviewDocument(document: PointRead, id: string): Promise<Document | null> {
  const { data } = await document.get()
  if (data === null) {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !('_id' in data) || data._id !== id) {
    throw new Error('配图审核点读记录无效')
  }
  return data as Document
}

export function nodeImageReviewCollections(transaction: NodeImageReviewCollections) {
  return {
    collection(name: Collection) {
      const collection = transaction.collection(name)
      return {
        doc(id: string) {
          const document = collection.doc(id)
          return {
            async get() {
              try {
                return nodeResult(await document.get())
              }
              catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 'DOCUMENT_NOT_FOUND') {
                  return { data: null }
                }
                throw error
              }
            },
            async set({ data }: { data: Document }) {
              const { updated } = nodeResult(await document.set(data))
              return { _id: id, stats: { updated } }
            },
            async update({ data }: { data: Document }) {
              const { updated } = nodeResult(await document.update(data))
              return { stats: { updated } }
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
