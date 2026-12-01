import type { SpeedTestClock } from '../../features/speed-test/index'
import { localSpeedHistory } from '../../features/history/local-runtime'
import { composeV1SpeedTest } from '../speed-test/home-v1'
import { createPublicEgressSource } from '../speed-test/public-egress'
import { networkInformation, wechatSpeedTestConnection } from './network'

const clock: SpeedTestClock = {
  now: Date.now,
  calendarNow: Date.now,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
}

const hub = {
  origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
  appKey: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
}

// 微信匿名请求与 WSS 缺少准入证据，自查与测速均不能用通用 wx.request 替代。
export const { home: speedTestHome } = composeV1SpeedTest({
  ...hub,
  idleClock: clock,
  connection: wechatSpeedTestConnection,
  localHistory: localSpeedHistory,
  readIpHintConsent: () => false,
})

const publicEgress = createPublicEgressSource({ ...hub, clock })
if (publicEgress) {
  networkInformation.configurePublicIpReader(publicEgress)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
