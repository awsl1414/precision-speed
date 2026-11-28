import type { RankingScoreCatalog } from './index.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createRankingClient } from './index.ts'

type ScoreCombination = NonNullable<ReturnType<RankingScoreCatalog['getCombination']>>

export interface RankingRegistration {
  getCombination: (pair: Parameters<RankingScoreCatalog['getCombination']>[0]) => (ScoreCombination & { readonly nodeLabel: string }) | undefined
}

let registration: RankingRegistration | undefined

export function registerRankingScoreCatalog(catalog: RankingRegistration): void {
  registration = catalog
}

export const rankingScoreCatalog: RankingRegistration = {
  getCombination: pair => registration?.getCombination(pair),
}

export const rankingClient = createRankingClient(cloudRuntime)
