import type { SpeedTestClock } from '../../features/speed-test/index'
import { localSpeedHistory } from '../../features/history/local-runtime'
import { composeV1SpeedTest } from '../speed-test/home-v1'
import { createPublicEgressSource } from '../speed-test/public-egress'
import { createWechatCandidatePort } from './candidates'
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

// 联调门：只有显式打开时才注入可信候选端口；默认闭锁，发布包不因配置项而有网络副作用。
// adapterFor 仍为空，因为测量适配器尚无生产实现，所以只能验到候选 GET 与失败展示。
const trusted = import.meta.env.VITE_PRECISION_SPEED_HUB_TRUSTED === '1'
  ? {
      clock,
      candidates: createWechatCandidatePort({ clock }),
      adapterFor: () => undefined,
    }
  : undefined

// 微信匿名请求与 WSS 缺少准入证据，自查与测速均不能用通用 wx.request 替代。
export const { home: speedTestHome } = composeV1SpeedTest({
  ...hub,
  idleClock: clock,
  connection: wechatSpeedTestConnection,
  localHistory: localSpeedHistory,
  readIpHintConsent: () => false,
  ...(trusted ? { trusted } : {}),
})

const publicEgress = createPublicEgressSource({ ...hub, clock })
if (publicEgress) {
  networkInformation.configurePublicIpReader(publicEgress)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
