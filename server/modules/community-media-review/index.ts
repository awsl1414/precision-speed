import type { ImageReviewBatchReport, ImageReviewDiagnostic, ImageReviewOptions } from './ports.ts'
import { consumeInbox } from './progress.ts'
import { createImageReviewWork } from './work.ts'

export type * from './ports.ts'
export { imageReviewWorkKind } from './ports.ts'
export { cancelPostImageReview, imageReviewTraceKey, imageReviewWorkId, stagePostImageReview } from './submission.ts'

const batchLimit = 50

export function createCommunityMediaReview(options: ImageReviewOptions) {
  const { appId, store, leaseMs, now = Date.now } = options
  if (!appId || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new TypeError('配图审核接入配置无效')
  }
  const { processWork } = createImageReviewWork({ ...options, now })
  let running = false

  async function runBatch({ stopAtMs }: { readonly stopAtMs: number }): Promise<ImageReviewBatchReport> {
    const nowMs = now()
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(stopAtMs)) {
      throw new TypeError('配图审核运行时刻无效')
    }
    if (running || stopAtMs <= nowMs) {
      return { handled: 0, diagnostics: [] }
    }

    running = true
    try {
      const candidates = (await store.scanDue({ nowMs, limit: batchLimit }, { stopAtMs })).slice(0, batchLimit)
      const diagnostics: ImageReviewDiagnostic[] = []
      let handled = 0
      async function worker() {
        while (handled < candidates.length && now() < stopAtMs) {
          const candidate = candidates[handled++]
          try {
            const result = candidate.kind === 'work'
              ? await processWork(candidate.id, stopAtMs)
              : await store.transaction(async (tx) => {
                  const entry = await tx.getInbox(candidate.id)
                  const startedAtMs = now()
                  return entry && entry.nextRunAtMs <= startedAtMs && startedAtMs < stopAtMs
                    ? consumeInbox(tx, appId, entry, startedAtMs)
                    : []
                }, { stopAtMs })
            diagnostics.push(...result)
          }
          catch {
            diagnostics.push('maintenanceFailed')
          }
        }
      }
      await Promise.all([worker(), worker()])
      return { handled, diagnostics }
    }
    catch {
      return { handled: 0, diagnostics: ['maintenanceFailed'] }
    }
    finally {
      running = false
    }
  }

  return { runBatch }
}
