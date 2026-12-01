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

export const rankingClient = createRankingClient(cloudRuntime)

const environment = import.meta.env?.VITE_PRECISION_CLOUD_ENV?.trim()
const publicationKey = `precision-speed:ranking-publication:v1:${environment}`
const requestPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let requestSequence = 0

let publication: ReturnType<typeof createRankingPublication> | undefined

function legacyPublication() {
  // 页面共用发行共享块，只有历史行权调用才检查旧云和读取发布日志。
  return publication ??= createRankingPublication({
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
}

export const rankingPublication: ReturnType<typeof createRankingPublication> = {
  getSnapshot: (...args) => legacyPublication().getSnapshot(...args),
  read: (...args) => legacyPublication().read(...args),
  createConfirmation: (...args) => legacyPublication().createConfirmation(...args),
  createListWithdrawal: (...args) => legacyPublication().createListWithdrawal(...args),
  withCheckedStatus: (...args) => legacyPublication().withCheckedStatus(...args),
}
