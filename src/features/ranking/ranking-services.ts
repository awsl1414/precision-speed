import type { RankingScoreCatalog } from './index.ts'
import { readRankingReleaseCatalog } from '../../../server/adapters/cloudbase/business/ranking-release.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { HISTORY_LIMIT } from '../history/index.ts'
import { createRankingClient } from './index.ts'
import { createRankingPublication } from './publication.ts'

type ScoreCombination = NonNullable<ReturnType<RankingScoreCatalog['getCombination']>>

export interface RankingRegistration {
  getCombination: (pair: Parameters<RankingScoreCatalog['getCombination']>[0]) => (ScoreCombination & { readonly nodeLabel: string }) | undefined
}

let registration: RankingRegistration | undefined = readRankingReleaseCatalog(import.meta.env?.VITE_PRECISION_SPEED_TEST_MANIFEST)

export function registerRankingScoreCatalog(catalog: RankingRegistration): void {
  registration = catalog
}

export const rankingScoreCatalog: RankingRegistration = {
  getCombination: pair => registration?.getCombination(pair),
}

export const rankingClient = createRankingClient(cloudRuntime)

const environment = import.meta.env?.VITE_PRECISION_CLOUD_ENV?.trim()
const publicationKey = `precision-speed:ranking-publication:v1:${environment}`
const requestPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let requestSequence = 0

export const rankingPublication = createRankingPublication({
  client: rankingClient,
  identity: cloudRuntime.identity,
  catalog: rankingScoreCatalog,
  configured: !!environment && typeof wx !== 'undefined' && !!wx.cloud,
  journal: environment && typeof wx !== 'undefined'
    ? {
        read: () => wx.getStorageSync<unknown>(publicationKey),
        write: entries => wx.setStorageSync(publicationKey, [...entries]
          .sort((a, b) => b.finishedAtMs - a.finishedAtMs)
          .slice(0, HISTORY_LIMIT + 1)),
      }
    : undefined,
  createRequestId: () => `ranking-${requestPrefix}-${++requestSequence}`,
})
