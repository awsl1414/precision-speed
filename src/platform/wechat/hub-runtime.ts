import type { RankingTrustedPorts } from './hub-trusted.ts'
import { createHubCommunityIdentity } from '../../features/identity/hub-identity.ts'
import { hubTrustedEnabled } from './hub-env.ts'
import { createHubTrustedAssembly } from './hub-trusted.ts'

// 唯一受信装配入口，也是社区与举报的唯一后端出口。门控关闭时为 undefined，
// 消费层据此返回闭锁端口：远端不可用、零请求、零登录，不存在第二条后端路径。
// 门控打开而配置不合格时，`createHubTrustedAssembly` 直接抛错，构建不会带错启动。
// 宿主测试直接以纯 Node 加载本模块，没有 `import.meta.env`，因此先探测再读其余配置。
const assembly = typeof import.meta.env === 'undefined'
  ? undefined
  : createHubTrustedAssembly({
      trusted: hubTrustedEnabled,
      origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
      app: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
      environment: import.meta.env.VITE_PRECISION_SPEED_HUB_ENVIRONMENT,
      appId: import.meta.env.VITE_PRECISION_SPEED_HUB_APP_ID,
      maxClockSkewMs: import.meta.env.VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS,
    })

export const hubTrustedRankingPorts: RankingTrustedPorts | undefined = assembly?.ranking

/** 网络详情的公网出口自查端口：与排行共用同一受信装配与宿主请求出口。 */
export const hubTrustedPublicEgress = assembly?.publicEgress

export const hubSession = assembly?.session

/**
 * 测速上报需要的身份与出站来源：与历史页共用同一个受信装配、同一个本人成绩会话和唯一 Bearer。
 * 门控关闭时为 undefined，首页据此保持「本机只存、不上报」，不会出现半装配。
 */
export const hubTrustedReportingSources = assembly?.reporting

/**
 * 社区文字、作者与配图的 Hub 消费层。身份投影、R7 客户端与配图出口共用
 * 一个受信装配和同一个身份实例：页面切换上下文时只有一份会话提示。
 * 门控关闭时为 undefined，`communityAuthor/sources.ts` 据此给出闭锁端口。
 */
// 先建唯一身份实例再派生两个来源，避免举报页与社区页各自维护一份登录提示。
const communityIdentity = assembly ? createHubCommunityIdentity(assembly.community) : undefined

export const hubCommunityRuntime = assembly && communityIdentity
  ? {
      community: assembly.community.client,
      identity: communityIdentity,
      createActionKey: assembly.community.createActionKey,
      // 打开社区页时由页面调用一次：只在无会话冷启动下把快照提升为游客，已登录无效。
      confirmGuestRead: assembly.community.confirmGuestRead,
      // 配图与文字共用同一会话内核；缺出口时页面闭锁配图能力。
      media: assembly.community.media,
    }
  : undefined

/**
 * 举报与维护的 Hub 消费层：页面用同一身份实例取得会话句柄，真实 Bearer 只在 B6 内核。
 * 门控关闭时为 undefined，`moderation/sources.ts` 据此给出闭锁端口与空的动作键。
 */
export const hubModerationRuntime = assembly && communityIdentity
  ? {
      client: assembly.community.moderation,
      identity: communityIdentity,
      createActionKey: assembly.community.createActionKey,
    }
  : undefined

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
