import type { IdentityAction } from './contracts.ts'

export type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPrompt, IdentitySnapshot, IdentityState, IdentitySurface } from './contracts.ts'

export const identityDescriptions: Record<IdentityAction, string> = {
  'publish-score': '登录后可以公开这条成绩，并管理自己发布的记录。',
  'withdraw-score': '请重新登录以确认这条成绩属于你。操作页面会保留。',
  'withdraw-ranking-score': '请重新登录后撤回自己的公开成绩。',
  'delete-published-history': '这条历史记录已公开。请重新登录以确认归属，再删除并撤回。',
  'publish-post': '登录后可以发布这篇帖子。登录完成后会返回草稿，你可以再次确认发布。',
  'reply': '登录后即可继续发送回复，已填写的内容会保留。',
  'delete-community-content': '请重新登录后继续管理自己的社区内容。',
  'report': '登录后可继续提交已选原因。你会回到刚才的举报页面。',
  'moderate': '登录后将核对维护权限，并进入举报处理。',
}
