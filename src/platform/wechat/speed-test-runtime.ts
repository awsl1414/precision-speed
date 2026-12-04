import type { SpeedTestClock } from '../../features/speed-test/index'
import { localSpeedHistory } from '../../features/history/local-runtime'
import { composeV1SpeedTest } from '../speed-test/home-v1'
import { createPublicEgressSource } from '../speed-test/public-egress'
import { REPORTING_POLICY_DEFAULTS } from '../speed-test/reporting'
import { createWechatCandidatePort } from './candidates'
import { hubTrustedEnabled } from './hub-env'
import { hubTrustedPublicEgress, hubTrustedReportingSources } from './hub-runtime'
import { createWechatMeasurementAdapter, SPEEDTEST_CN_V3_ADAPTER_ID, SPEEDTEST_CN_V3_METHOD_ID } from './measurement-adapter'
import { networkInformation, wechatSpeedTestConnection } from './network'
import { createWechatReportingPort } from './reporting-port'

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

// 可信端口只在同一个联调门上注入：判定取自 `hub-env`，与受信装配共用一次读取。
// 门控关闭时不产生候选端口与真实测量适配器，默认闭锁，发布包不因配置项而有网络副作用。
// 适配器按 adapterId 精确注入，未登记的键一律不接。
const trusted = hubTrustedEnabled
  ? (() => {
      const adapter = createWechatMeasurementAdapter({ clock })
      return {
        clock,
        candidates: createWechatCandidatePort({ clock }),
        adapterFor: (id: string) => id === SPEEDTEST_CN_V3_ADAPTER_ID ? adapter : undefined,
      }
    })()
  : undefined

// 上报端口只在同一道联调门上、且受信装配真的给出本人成绩会话时才注入：
// 身份、唯一 Bearer、凭证到期和失效广播都来自那份装配，本模块只补绝对时钟、安全 UUID 与政策窗。
// 没有可信来源时保持 undefined，首页照旧只本机保存，不会自建游客或匿名上报。
const reporting = trusted && hubTrustedReportingSources
  ? createWechatReportingPort({
      ...hubTrustedReportingSources,
      methodId: SPEEDTEST_CN_V3_METHOD_ID,
      policy: REPORTING_POLICY_DEFAULTS,
      now: clock.calendarNow,
    })
  : undefined

// 微信匿名请求与 WSS 缺少准入证据，自查与测速均不能用通用 wx.request 替代。
export const { home: speedTestHome } = composeV1SpeedTest({
  ...hub,
  idleClock: clock,
  connection: wechatSpeedTestConnection,
  localHistory: localSpeedHistory,
  readIpHintConsent: () => false,
  ...(trusted ? { trusted } : {}),
  ...(reporting ? { reporting } : {}),
})

// 公网出口自查需要「配置有效 + 受信装配已给出匿名 GET」两个条件同时成立。
// 只给 origin/app 而不注入 `trusted` 会让来源永远返回 undefined，详情页一直停在「暂不可用」；
// 反过来，缺受信装配时也不能临时改用通用 `wx.request` 自建出口。
const publicEgress = createPublicEgressSource({ ...hub, clock, ...(hubTrustedPublicEgress ? { trusted: hubTrustedPublicEgress } : {}) })
if (publicEgress) {
  networkInformation.configurePublicIpReader(publicEgress)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
