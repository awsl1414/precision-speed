import type { IdentityAction, IdentityFailure } from './contracts.ts'

/**
 * 登录提示与登录失败说法的唯一来源。
 *
 * 三种情况分开说，不混用：从未登录、会话过期、网络失败导致无法核验。
 * 登录弹层的说明、入口拦截后的行内提示、写操作失败的原因都读这里，
 * 不在各模块各写一份。
 *
 * `identityDescriptions` 里成绩、历史与维护的四条仍按「登录后回到原页面，由用户继续确认」
 * 描述：它们走的是 `ensureSession` 直接校验，不在本次社区入口拦截的范围内。
 */
export const identityDescriptions: Record<IdentityAction, string> = {
  'publish-score': '登录后可以公开这条成绩，并管理自己发布的记录。',
  'withdraw-score': '请重新登录以确认这条成绩属于你。操作页面会保留。',
  'withdraw-ranking-score': '请重新登录后撤回自己的公开成绩。',
  'delete-published-history': '这条历史记录已公开。请重新登录以确认归属，再删除并撤回。',
  'publish-post': '需要登录后才能发帖。登录完成后会直接进入发帖页。',
  'reply': '需要登录后才能回复。登录完成后会继续原来的回复。',
  'delete-community-content': '需要登录后才能删除社区内容。登录完成后会继续原来的操作。',
  'report': '需要登录后才能举报。登录完成后会回到原来的举报原因选择。',
  'moderate': '登录后将核对维护权限，并进入举报处理。',
}

/** 从未登录：说明为什么要登录，并带上具体动作。 */
export function loginRequirementMessage(label: string): string {
  return `需要登录后才能${label}。`
}

/** 会话过期与网络失败两种说法分开：不要用「登录已失效」描述一次网络故障。 */
export function authFailureMessage(error: IdentityFailure): string {
  return error.code === 'AUTH_REQUIRED'
    ? '登录已失效，请重新登录。'
    : '暂时无法核验登录状态，请稍后重试。'
}
