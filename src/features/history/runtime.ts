import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage'
import { rankingPublication } from '../ranking/ranking-services'
import { createSpeedUnitPreference } from '../speed-units/index'
import { createHistoryPublication } from './publication'

const SPEED_UNIT_KEY = 'precision-speed:speed-unit:v1'

export { rankingPublication }
export const historyPublication = createHistoryPublication(wechatSpeedHistoryStorage, rankingPublication)
export const speedHistory = historyPublication.history

export const speedUnitPreference = createSpeedUnitPreference({
  read: () => wx.getStorageSync<unknown>(SPEED_UNIT_KEY),
  write: unit => wx.setStorageSync(SPEED_UNIT_KEY, unit),
})
