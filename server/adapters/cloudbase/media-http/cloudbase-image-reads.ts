import type { MediaStore } from '../../../modules/community-media/index.ts'
import type { MediaCollection, MediaProofCollection } from '../business/media-database.ts'
import type { CloudbaseMediaScope } from '../business/media-records.ts'
import { clearTimeout, setTimeout } from 'node:timers'
import { cloudbaseMediaTransaction } from '../business/media-store.ts'

type CollectionName = MediaCollection | MediaProofCollection

interface CloudbaseImageReadTransaction {
  collection: (name: CollectionName) => {
    doc: (id: string) => { get: () => Promise<{ data: unknown }> }
  }
}

export interface CloudbaseImageReadDatabase {
  runTransaction: <T>(work: (transaction: CloudbaseImageReadTransaction) => Promise<T>, retries: number) => Promise<T>
}

const transactionDeadlineMs = 4000

export function readOnly(): never {
  throw new Error('图片下载只提供读取能力')
}

async function getDocument(transaction: CloudbaseImageReadTransaction, name: CollectionName, id: string) {
  try {
    return await transaction.collection(name).doc(id).get()
  }
  catch (error) {
    // 点读缺失文档可拒绝授权。缺失集合也用 HTTP 404，需保留为暂不可用。
    if (error && typeof error === 'object' && 'code' in error && error.code === 'DOCUMENT_NOT_FOUND') {
      return { data: null }
    }
    throw error
  }
}

export function createCloudbaseImageReadStore(database: CloudbaseImageReadDatabase, scope: CloudbaseMediaScope): MediaStore {
  return {
    scanCleanup: readOnly,
    async transaction(work) {
      const pending = database.runTransaction(transaction => work(cloudbaseMediaTransaction({
        collection: name => ({
          doc: id => ({
            get: () => getDocument(transaction, name, id),
            set: readOnly,
            remove: readOnly,
          }),
          add: readOnly,
        }),
      }, scope)), 0)

      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(reject, transactionDeadlineMs, new Error('图片授权事务超时'))
      })
      try {
        return await Promise.race([pending, deadline])
      }
      finally {
        clearTimeout(timer)
      }
    },
  }
}
