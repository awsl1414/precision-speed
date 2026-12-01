import type { SpeedTestClock } from '../../features/speed-test/index'
import { composeV1SpeedTest } from '../speed-test/home-v1'
import { createPublicIpLookup } from '../speed-test/public-ip-lookup'
import { configurePublicIpReader, networkInformation, wechatSpeedTestConnection } from './network'

const clock: SpeedTestClock = {
  now: Date.now,
  calendarNow: Date.now,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
}

// 微信匿名请求与 WSS 适配缺少准入证据，不用通用 wx.request 装配测速。
export const { home: speedTestHome } = composeV1SpeedTest({
  origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
  appKey: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
  idleClock: clock,
  connection: wechatSpeedTestConnection,
  readIpHintConsent: () => false,
})

function readDetailsSource(raw: string | undefined): ReturnType<typeof createPublicIpLookup> {
  if (raw) {
    try {
      const config: unknown = JSON.parse(raw)
      return createPublicIpLookup({ clock }, config)
    }
    catch {
      return undefined
    }
  }
}

const detailsPublicIp = readDetailsSource(import.meta.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP)
if (detailsPublicIp) {
  configurePublicIpReader(detailsPublicIp)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
