import type { SpeedHistoryRecord } from '../history/index.ts'
import { createRankingPageState, RANKING_WINDOW_MS, toScoreReport } from './index.ts'

type PageOptions = Parameters<typeof createRankingPageState>[0]

export function createRankingRuntime(options: PageOptions) {
  const { client, catalog, schedule } = options

  return {
    page: createRankingPageState(options),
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
