import type { RankListItem } from './index.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { speedHistory } from '../history/runtime.ts'
import { rankingClient, rankingPublication, rankingScoreCatalog } from './ranking-services.ts'
import { createRankingRuntime } from './view-state.ts'

export const rankingRuntime = createRankingRuntime({
  client: rankingClient,
  history: speedHistory,
  catalog: rankingScoreCatalog,
  readSessionToken: () => cloudRuntime.identity.currentCredential()?.sessionToken,
  includeMineRevision: true,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
})

export function createRankListWithdrawal(item: Readonly<RankListItem>) {
  const token = rankingRuntime.page.getWithdrawalSession(item)
  return token ? rankingPublication.createListWithdrawal(item, token) : undefined
}
