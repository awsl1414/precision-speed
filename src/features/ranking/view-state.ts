import type { SpeedHistoryRecord } from '../history/index.ts'
import type { RankingPublicationStatus, RankingScoreCatalog, RankListItem } from './index.ts'
import { createRankingPageState, RANKING_WINDOW_MS, toScoreReport } from './index.ts'

type PageOptions = Parameters<typeof createRankingPageState>[0]
export interface RankingOwnershipActions {
  canOpenResultPreview: (record: SpeedHistoryRecord) => boolean
  openResultPreview: (record: SpeedHistoryRecord) => Promise<void>
  openListWithdrawal: (item: Readonly<RankListItem>) => Promise<RankingPublicationStatus | undefined>
}

export function createRankingRuntime({
  client,
  history,
  catalog,
  readSessionToken,
  schedule,
}: Omit<PageOptions, 'catalog'> & { catalog: RankingScoreCatalog }) {
  let ownership: RankingOwnershipActions | undefined
  const ownershipListeners = new Set<(actions: RankingOwnershipActions) => void>()
  const page = createRankingPageState({ client, history, catalog, readSessionToken, schedule })

  return {
    page,
    getOwnershipActions: () => ownership,
    registerOwnershipActions(actions: RankingOwnershipActions) {
      ownership = actions
      for (const listener of ownershipListeners) {
        listener(actions)
      }
    },
    subscribeOwnership(listener: (actions: RankingOwnershipActions) => void) {
      ownershipListeners.add(listener)
      return () => {
        ownershipListeners.delete(listener)
      }
    },
    resultEligibility(record: SpeedHistoryRecord) {
      const report = toScoreReport(record, catalog)
      const now = client.serverNowMs()
      if (!report || report.finishedAtMs > now) {
        return 'unavailable'
      }
      return report.finishedAtMs + RANKING_WINDOW_MS > now ? 'eligible' : 'expired'
    },
    createResultState(readResult: () => SpeedHistoryRecord | undefined) {
      return createRankingPageState({
        client,
        catalog,
        schedule,
        history: {
          list() {
            const record = readResult()
            return { status: 'ready', value: record ? [record] : [] }
          },
        },
      })
    },
  }
}
