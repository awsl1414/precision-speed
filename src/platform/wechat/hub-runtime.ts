import type { RankingTrustedPorts } from './hub-trusted.ts'
import { createHubTrustedAssembly } from './hub-trusted.ts'

// 唯一受信装配入口。环境门控关闭、配置不全或缺端口时为 undefined，
// 页面据此保持原闭锁行为：远端不可用、零请求、零登录。
const assembly = createHubTrustedAssembly({
  trusted: import.meta.env.VITE_PRECISION_SPEED_HUB_TRUSTED,
  origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
  app: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
  environment: import.meta.env.VITE_PRECISION_SPEED_HUB_ENVIRONMENT,
  appId: import.meta.env.VITE_PRECISION_SPEED_HUB_APP_ID,
  maxClockSkewMs: import.meta.env.VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS,
})

export const hubTrustedRankingPorts: RankingTrustedPorts | undefined = assembly?.ranking

export const hubSession = assembly?.session

let started = false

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
