import type { SpeedHistoryStorage } from '../../features/history/index.ts'

const HISTORY_KEY = 'precision-speed:speed-history:v1'

export const wechatSpeedHistoryStorage: SpeedHistoryStorage = {
  read() {
    const stored = wx.getStorageSync<unknown>(HISTORY_KEY)
    return stored === '' ? undefined : stored
  },
  write(records) {
    wx.setStorageSync(HISTORY_KEY, records)
  },
}
