import type { RankingTrustedPorts } from './hub-trusted.ts'
import { createHubCommunityIdentity } from '../../features/identity/hub-identity.ts'
import { createReportingPreferenceClient } from '../../features/result-reporting/preference.ts'
import { createHubTrustedAssembly } from './hub-trusted.ts'

// 唯一受信装配入口。环境门控关闭、配置不全或缺端口时为 undefined，
// 页面据此保持原闭锁行为：远端不可用、零请求、零登录。
// 宿主测试直接以纯 Node 加载本模块，没有 `import.meta.env`，因此先探测再读。
const assembly = typeof import.meta.env === 'undefined'
  ? undefined
  : createHubTrustedAssembly({
      trusted: import.meta.env.VITE_PRECISION_SPEED_HUB_TRUSTED,
      origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
      app: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
      environment: import.meta.env.VITE_PRECISION_SPEED_HUB_ENVIRONMENT,
      appId: import.meta.env.VITE_PRECISION_SPEED_HUB_APP_ID,
      maxClockSkewMs: import.meta.env.VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS,
    })

export const hubTrustedRankingPorts: RankingTrustedPorts | undefined = assembly?.ranking

export const hubSession = assembly?.session

/**
 * 社区文字与作者的 Hub 消费层。身份投影与 R7 客户端都只在门控装配成功时创建，
 * 关闭时为 undefined，页面据此保留原 cloudRuntime 行为，不会出现半迁移。
 */
export const hubCommunityRuntime = assembly
  ? {
      community: assembly.community.client,
      identity: createHubCommunityIdentity(assembly.community),
      createActionKey: assembly.community.createActionKey,
    }
  : undefined

let started = false

/**
 * 上报开关消费层。成绩出口未装配时端口为 undefined；页面据此隐藏开关，
 * 不在无远端能力时伪造默认开启。动作键来自同一受信随机池。
 */
export const hubReportingPreference = assembly
  ? createReportingPreferenceClient({
      port: assembly.createReportingPreference(),
      createActionKey: assembly.createActionKey,
    })
  : undefined

/**
 * 在应用入口调用一次。绑定本身不发请求、不登录；历史页与话题页据此取得消费层单例。
 * 重复调用无副作用，便于页面在测试或直接打开时自行兜底。
 */
export function ensureHubTrustedRuntime(): void {
  if (!assembly || started) {
    return
  }
  started = true
  assembly.bindResults()
  assembly.bindTopics()
}
