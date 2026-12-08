import type { IdentityAction, IdentityPrompt, IdentitySnapshot, IdentitySurface } from './contracts.ts'
import { ref } from 'wevu'

/** 身份面里属于给定动作集合的提示；其它动作的提示返回 `null`，由各自的页面负责。 */
export function promptOf(snapshot: IdentitySnapshot, actions: ReadonlySet<IdentityAction>): IdentityPrompt | null {
  return snapshot.prompt && actions.has(snapshot.prompt.action) ? snapshot.prompt : null
}

/** 结果区「公开成绩」触发的身份动作。登录提示的说明取自 `identityDescriptions`。 */
export const publishScoreActions: ReadonlySet<IdentityAction> = new Set(['publish-score'])

/**
 * 按动作集合订阅身份面的登录提示。
 *
 * `ensureSession(action)` 把提示写进 `snapshot.prompt` 并广播，页面必须订阅才看得见：
 * 提示不是页面自己画的状态。这里按动作键收窄，是为了让身份面同时存在成绩、社区等
 * 其它动作的提示时，本页不把别人的提示画在自己身上。
 *
 * `login`/`cancelLogin` 交回身份面，页面只转发用户点击；`dispose` 解自身的订阅并收回本页触发的提示。
 */
export function useIdentityPrompt(identity: IdentitySurface, actions: ReadonlySet<IdentityAction>) {
  const prompt = ref<IdentityPrompt | null>(null)

  const unsubscribe = identity.subscribe((snapshot) => {
    prompt.value = promptOf(snapshot, actions)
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
