import { createSpeedUnitPreference } from '../speed-units/index.ts'

const SPEED_UNIT_KEY = 'precision-speed:speed-unit:v1'

export const speedUnitPreference = createSpeedUnitPreference({
  read: () => wx.getStorageSync<unknown>(SPEED_UNIT_KEY),
  write: unit => wx.setStorageSync(SPEED_UNIT_KEY, unit),
})
