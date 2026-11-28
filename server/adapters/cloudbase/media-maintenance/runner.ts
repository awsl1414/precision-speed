import type { ImageReviewBatchReport } from '../../../modules/community-media-review/index.ts'
import type { createCommunityMedia } from '../../../modules/community-media/index.ts'
import type { MediaObjectKind } from '../../../modules/community-media/model.ts'
import type { CosMaintenanceStorage } from '../media-cos/index.ts'

type Media = ReturnType<typeof createCommunityMedia>
type CleanupReport = Awaited<ReturnType<Media['cleanupMedia']>>

export interface MaintenanceBudget {
  readonly stopAtMs: number
  readonly signal: AbortSignal
}

export interface MediaInspectionCursors {
  readonly read: (kind: MediaObjectKind, budget: MaintenanceBudget) => Promise<{ readonly version: string, readonly marker: string | null } | null>
  readonly advance: (input: {
    readonly kind: MediaObjectKind
    readonly version: string | null
    readonly marker: string | null
  }, budget: MaintenanceBudget) => Promise<boolean>
}

export type PurgeExpiredMediaReview = (query: MaintenanceBudget & { readonly nowMs: number, readonly limit: number }) => Promise<number>

export interface MaintenanceBatch {
  readonly review: (budget: MaintenanceBudget) => Promise<ImageReviewBatchReport>
  readonly media: Pick<Media, 'cleanupMedia' | 'observeUnregisteredObject'>
  readonly purgeExpired: PurgeExpiredMediaReview
  readonly inspection?: {
    readonly kinds: readonly MediaObjectKind[]
    readonly cursors: MediaInspectionCursors
    readonly listObjects: CosMaintenanceStorage['listObjects']
  }
}

const batchLimit = 50
type StageFailure = 'reviewFailed' | 'cleanupFailed' | 'inspectionFailed' | 'purgeFailed' | 'assemblyFailed'

export function createMaintenanceRunner(now = Date.now) {
  let running = false

  return async function runMaintenance(stopAtMs: number, open: (budget: MaintenanceBudget) => Promise<MaintenanceBatch>) {
    const stats = {
      review: { handled: 0, diagnostics: [] } as ImageReviewBatchReport,
      cleanup: { cleaned: 0, skipped: 0, retry: 0, paused: 0 } as CleanupReport,
      inspection: { pages: 0, observed: 0 },
      purged: 0,
      diagnostics: [] as StageFailure[],
    }
    if (running) {
      return { status: 'busy' as const, ...stats }
    }
    const duration = stopAtMs - now()
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_483_647) {
      return { status: 'budgetExhausted' as const, ...stats }
    }

    running = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), duration).unref()
    const budget = { stopAtMs, signal: controller.signal }
    const live = () => !budget.signal.aborted && now() < stopAtMs

    async function stage(failure: StageFailure, work: () => Promise<void>) {
      if (!live()) {
        return
      }
      try {
        await work()
      }
      catch {
        stats.diagnostics.push(failure)
      }
    }

    try {
      const { review, media, inspection, purgeExpired } = await open(budget)
      async function inspect() {
        if (!inspection) {
          return
        }
        const { cursors, kinds, listObjects } = inspection
        for (const kind of kinds) {
          await stage('inspectionFailed', async () => {
            const checkpoint = await cursors.read(kind, budget)
            if (!live()) {
              return
            }
            const { keys, nextMarker } = await listObjects({
              kind,
              limit: batchLimit,
              ...(checkpoint?.marker != null && { marker: checkpoint.marker }),
              deadlineMs: stopAtMs,
            })
            for (const key of keys) {
              if (!live()) {
                return
              }
              stats.inspection.observed += Number(await media.observeUnregisteredObject(key))
            }
            if (live() && await cursors.advance({ kind, version: checkpoint?.version ?? null, marker: nextMarker }, budget)) {
              stats.inspection.pages++
            }
          })
        }
      }
      await Promise.all([
        stage('reviewFailed', async () => {
          stats.review = await review(budget)
        }),
        stage('cleanupFailed', async () => {
          stats.cleanup = await media.cleanupMedia(batchLimit, stopAtMs)
        }),
        stage('purgeFailed', async () => {
          const purged = await purgeExpired({ ...budget, nowMs: now(), limit: batchLimit })
          if (!Number.isSafeInteger(purged) || purged < 0 || purged > batchLimit) {
            throw new RangeError('审核清理统计无效')
          }
          stats.purged = purged
        }),
        inspect(),
      ])
      return { status: live() ? 'completed' as const : 'budgetExhausted' as const, ...stats }
    }
    catch {
      stats.diagnostics.push('assemblyFailed')
      return { status: 'unavailable' as const, ...stats }
    }
    finally {
      clearTimeout(timer)
      controller.abort()
      running = false
    }
  }
}
