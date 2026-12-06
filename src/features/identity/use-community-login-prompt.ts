import type { IdentityAction, IdentityPrompt, IdentitySnapshot, IdentitySurface } from './contracts.ts'
import { ref } from 'wevu'

/**
 * 社区写入口能触发的身份动作键。
 *
 * 身份面是所有登录提示的唯一权威：`ensureSession(action)` 把提示写进 `snapshot.prompt` 并广播，
 * 页面订阅它即可上屏，不需要经写入器转发。这里按动作键收窄，是为了让身份面同时存在
 * 成绩、维护等其它动作的提示时，社区页不把别人的提示画在自己身上。
 */
const communityPromptActions: ReadonlySet<IdentityAction> = new Set([
  'publish-post',
  'reply',
  'delete-community-content',
  'report',
])

/** 身份面里属于社区入口的提示；其它动作的提示返回 `null`，由各自的页面负责。 */
export function communityPromptOf(snapshot: IdentitySnapshot): IdentityPrompt | null {
  return snapshot.prompt && communityPromptActions.has(snapshot.prompt.action) ? snapshot.prompt : null
}

/**
 * 社区页面（列表、详情、话题、我的发帖、发帖页）共用的登录提示订阅。
 *
 * 发帖、回复、删除、举报四个入口都先经 `gate.guardOperation`/`gate.execute`：没有会话时
 * 它调 `ensureSession` 弹提示，提示落在身份面。页面必须订阅身份面才看得见——写入器的
 * `confirm` 只在提交时被调用，`guardOperation` 不经过它，提示不能从那里转出来。
 *
 * `login`/`cancelLogin` 交回身份面，页面只转发用户点击；`dispose` 解自身的订阅并收回本页触发的提示。
 * 登录完成时 `settlePending()` 先清 `prompt` 再广播，页面快照里已是 `null`，因此正常续跑不受影响。
 */
export function useCommunityLoginPrompt(identity: IdentitySurface) {
  const prompt = ref<IdentityPrompt | null>(null)

  const unsubscribe = identity.subscribe((snapshot) => {
    prompt.value = communityPromptOf(snapshot)
  })

  return {
    prompt,
    login: () => {
      void identity.login()
    },
    cancelLogin: () => identity.cancelLogin(),
    dispose: () => {
      const pending = prompt.value
      unsubscribe()
      // 提示属于本页触发的动作；离开页面时不清会滞留到下一个订阅者。
      if (pending) {
        identity.cancelLogin()
      }
    },
  }
}
