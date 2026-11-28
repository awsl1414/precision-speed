import type { MediaReviewConflict, MediaReviewInbox, MediaReviewResult, NewMediaReviewInboxEntry } from './inbox.ts'
import { clearTimeout, setTimeout } from 'node:timers'

interface CloudbaseInboxTransaction {
  collection: (name: 'moderation_inbox') => {
    doc: (id: string) => {
      get: () => Promise<{ data: unknown }>
      create: (data: Omit<NewMediaReviewInboxEntry, 'id'>) => Promise<{ id: string }>
      update: (data: { state: 'conflict', conflict: unknown }) => Promise<{ updated: number }>
    }
  }
}

export interface CloudbaseInboxDatabase {
  command: { set: (value: MediaReviewConflict) => unknown }
  runTransaction: (work: (transaction: CloudbaseInboxTransaction) => Promise<void>, retries: number) => Promise<unknown>
}

const transactionDeadlineMs = 4000

function readResult(value: unknown): MediaReviewResult {
  if (value && typeof value === 'object'
    && 'version' in value && typeof value.version === 'number' && Number.isInteger(value.version)
    && 'errorCode' in value && typeof value.errorCode === 'number' && Number.isInteger(value.errorCode)
    && 'suggest' in value && (value.suggest === null || value.suggest === 'pass' || value.suggest === 'review' || value.suggest === 'risky')) {
    return { version: value.version, errorCode: value.errorCode, suggest: value.suggest }
  }
  throw new Error('媒体审核收件的结果字段无效')
}

function readEntry(data: unknown, id: string): { result: MediaReviewResult, conflict?: MediaReviewConflict } {
  if (!data || typeof data !== 'object' || !('_id' in data) || data._id !== id || !('result' in data)) {
    throw new Error('媒体审核收件记录无效')
  }
  const result = readResult(data.result)
  if (!('conflict' in data)) {
    return { result }
  }
  const { conflict } = data
  if (!conflict || typeof conflict !== 'object' || !('result' in conflict) || !('receivedAtMs' in conflict)
    || typeof conflict.receivedAtMs !== 'number' || !Number.isSafeInteger(conflict.receivedAtMs) || conflict.receivedAtMs < 0) {
    throw new Error('媒体审核收件的冲突字段无效')
  }
  return { result, conflict: { result: readResult(conflict.result), receivedAtMs: conflict.receivedAtMs } }
}

export function createCloudbaseMediaReviewInbox(database: CloudbaseInboxDatabase): MediaReviewInbox {
  return {
    async transaction(work) {
      const pending = database.runTransaction(async (transaction) => {
        const inbox = transaction.collection('moderation_inbox')
        await work({
          async get(id) {
            try {
              const { data } = await inbox.doc(id).get()
              return data === null ? null : readEntry(data, id)
            }
            catch (error) {
              // 单文档不存在时网关返回专用错误码。集合不存在也用 HTTP 404，需原样失败以保留重试。
              if (error && typeof error === 'object' && 'code' in error && error.code === 'DOCUMENT_NOT_FOUND') {
                return null
              }
              throw error
            }
          },
          async insert({ id, ...entry }) {
            const created = await inbox.doc(id).create(entry)
            if (created.id !== id) {
              throw new Error('媒体审核收件未写入指定主键')
            }
          },
          async markConflict(id, conflict) {
            const result = await inbox.doc(id).update({ state: 'conflict', conflict: database.command.set(conflict) })
            if (result.updated !== 1) {
              throw new Error('媒体审核收件未更新冲突状态')
            }
          },
        })
      }, 0)

      // 超时后由微信重投确认收件状态。SDK 可能仍在等待已经发出的提交请求。
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(reject, transactionDeadlineMs, new Error('媒体审核收件事务超时'))
      })
      try {
        await Promise.race([pending, deadline])
      }
      finally {
        clearTimeout(timer)
      }
    },
  }
}
