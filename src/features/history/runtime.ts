import type { RankingPublicationCatalog } from '../ranking/publication'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage'
import { createRankingClient } from '../ranking/client'
import { createRankingPublication } from '../ranking/publication'
import { createSpeedUnitPreference } from '../speed-units/index'
import { HISTORY_LIMIT } from './index'
import { createHistoryPublication } from './publication'

const SPEED_UNIT_KEY = 'precision-speed:speed-unit:v1'
const environment = import.meta.env?.VITE_PRECISION_CLOUD_ENV?.trim()
const publicationKey = `precision-speed:ranking-publication:v1:${environment}`
const catalog: RankingPublicationCatalog = { getCombination: () => undefined }
const requestPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let requestSequence = 0

export const rankingPublication = createRankingPublication({
  client: createRankingClient(cloudRuntime),
  identity: cloudRuntime.identity,
  catalog,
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

export const historyPublication = createHistoryPublication(wechatSpeedHistoryStorage, rankingPublication)
export const speedHistory = historyPublication.history

export const speedUnitPreference = createSpeedUnitPreference({
  read: () => wx.getStorageSync<unknown>(SPEED_UNIT_KEY),
  write: unit => wx.setStorageSync(SPEED_UNIT_KEY, unit),
})
