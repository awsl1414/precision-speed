import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { speedHistory } from '../history/runtime.ts'
import { rankingClient, rankingScoreCatalog } from './ranking-services.ts'
import { createRankingRuntime } from './view-state.ts'

export const rankingRuntime = createRankingRuntime({
  client: rankingClient,
  history: speedHistory,
  catalog: rankingScoreCatalog,
  readSessionToken: () => cloudRuntime.identity.currentCredential()?.sessionToken,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
})
