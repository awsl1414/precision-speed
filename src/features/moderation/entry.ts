import type { IdentitySnapshot, IdentityState, IdentitySurface } from '../identity/contracts.ts'

/**
 * 「举报处理」入口的可见性。只有当前会话已确认维护能力时才显示：游客、会话失效、
 * 以及维护能力尚未取到（Hub 上下文未落地时 `hub-identity` 投影为 false）都不显示，
 * 用户不会先进页面再被 `ModerationGate` 赶出来。
 *
 * 入口是提示，不是授权。`/pages/moderation/index` 仍须自行核验权限，
 * 直接跳转 URL 的请求由 `ModerationGate` 拒绝。判断只读会话状态，不发请求。
 */
export function moderationEntryVisible(session: IdentityState): boolean {
  return session.status === 'valid' && session.identity.canModerate
}

type IdentitySubscription = Pick<IdentitySurface, 'subscribe'>

/**
 * 把入口可见性绑定到身份快照。订阅发生在页面生命周期内，卸载时必须解绑，
 * 否则切换账号后旧页面仍会继续刷新可见性。
 *
 * 返回的就是 `subscribe` 的退订函数，调用方直接交给 `onUnload`。
 */
export function bindModerationEntry(
  identity: IdentitySubscription,
  publish: (visible: boolean) => void,
): () => void {
  let current: boolean | undefined
  return identity.subscribe(({ session }: IdentitySnapshot) => {
    const next = moderationEntryVisible(session)
    // 身份快照发布频繁（登录中、登录提示变化），只在结论变化时通知页面。
    if (next === current) {
      return
    }
    current = next
    publish(next)
  })
}
