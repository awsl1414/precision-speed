import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage'
import { createSpeedUnitPreference } from '../speed-units/index'
import { createSpeedHistory } from './index'

const SPEED_UNIT_KEY = 'precision-speed:speed-unit:v1'

export const speedHistory = createSpeedHistory(wechatSpeedHistoryStorage)

export const speedUnitPreference = createSpeedUnitPreference({
  read: () => wx.getStorageSync<unknown>(SPEED_UNIT_KEY),
  write: unit => wx.setStorageSync(SPEED_UNIT_KEY, unit),
})
