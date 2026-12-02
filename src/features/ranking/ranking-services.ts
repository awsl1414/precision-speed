import type { RankingScoreCatalog } from './index.ts'
import { readRankingReleaseCatalog } from '../../../server/adapters/cloudbase/business/ranking-release.ts'

type ScoreCombination = NonNullable<ReturnType<RankingScoreCatalog['getCombination']>>

// 这里只保留社区测速记录仍在使用的已签收登记查询。历史页的本人成绩读删与上榜行权
// 走 `features/history/hub-results-*`，不再经过旧云排行客户端、发布日志或微信会话。
export interface RankingRegistration {
  getCombination: (pair: Parameters<RankingScoreCatalog['getCombination']>[0]) => (ScoreCombination & { readonly nodeLabel: string }) | undefined
}

let registration: RankingRegistration | null | undefined

export function registerRankingScoreCatalog(catalog: RankingRegistration): void {
  registration = catalog
}

export const rankingScoreCatalog: RankingRegistration = {
  getCombination(pair) {
    if (registration === undefined) {
      registration = readRankingReleaseCatalog(import.meta.env?.VITE_PRECISION_SPEED_TEST_MANIFEST) ?? null
    }
    return registration?.getCombination(pair)
  },
}
