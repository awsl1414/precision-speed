import type { HubSessionSnapshot } from '../../platform/hub/community-port.ts'
import type { HubCommunityAssembly } from '../../platform/wechat/hub-trusted.ts'
import type { CommunityResult } from '../community/hub-r7-response.ts'
import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPrompt, IdentitySnapshot, IdentityState } from './contracts.ts'
import { identityDescriptions } from './copy.ts'

/**
 * 页面身份从 Hub 会话投影，而不是旧云身份。昵称和维护能力取 `community/me/context`：
 * Hub 读当前应用的维护角色表（T44 起反映真实权限），这里如实投影，页面不得自行推断。
 *
 * `IdentityCredential.sessionToken` 在这里只是“代次 + 主体”的本地句柄，用于页面判断
 * 归属和清理私有视图，不承载真实 Bearer；真实令牌由 B6 内核持有，不离开平台层。
 */
export interface HubCommunityIdentity {
  readonly subscribe: (listener: (snapshot: IdentitySnapshot) => void) => () => void
  readonly getSnapshot: () => IdentitySnapshot
  readonly currentSession: () => IdentityState
  readonly currentCredential: () => IdentityCredential | null
  /** 草稿归属用的稳定主体标识；昵称会变，不能作为长期归属。 */
  readonly currentAccount: () => string | undefined
  readonly refreshSession: () => Promise<IdentityState>
  readonly invalidateSession: (sessionToken: string) => void
  readonly ensureSession: (action: IdentityAction) => Promise<EnsureSessionResult>
  readonly login: () => Promise<void>
  readonly cancelLogin: () => void
  /** Hub 上下文投影；未登录或尚未取到时为 undefined，不补造默认昵称或维护能力。 */
  readonly context: () => { readonly nickname: string | null, readonly canModerate: boolean } | undefined
  readonly dispose: () => void
}

interface Pending {
  readonly action: IdentityAction
  readonly resolve: (result: EnsureSessionResult) => void
}

function failure(code: IdentityFailure['code'], retryable: boolean): IdentityFailure {
  return { code, retryable }
}

export function createHubCommunityIdentity(assembly: HubCommunityAssembly): HubCommunityIdentity {
  const session = assembly.login
  const port = session.community
  const client = assembly.client
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const contextTasks = new Map<number, ReturnType<typeof client.context>>()
  let prompt: IdentityPrompt | null = null
  let pending: Pending | undefined
  let loginTask: ReturnType<typeof session.loginFromIntent> | undefined
  let context: { readonly nickname: string | null, readonly canModerate: boolean } | undefined
  let contextGeneration: number | undefined
  let observedGeneration: number | undefined

  function member(): Extract<HubSessionSnapshot, { kind: 'member' }> | undefined {
    const snapshot = port?.current()
    return snapshot?.kind === 'member' ? snapshot : undefined
  }

  function credentialOf(snapshot: Extract<HubSessionSnapshot, { kind: 'member' }>): IdentityCredential {
    // 句柄按代次与主体派生：同代不变，换代或换号后必然变化，驱动页面清空私有视图。
    return { sessionToken: `hub:${snapshot.generation}:${snapshot.userId}`, expiresAtMs: Number.MAX_SAFE_INTEGER }
  }

  function state(): IdentityState {
    const current = member()
    if (current) {
      return {
        status: 'valid',
        identity: {
          // 上下文未到时昵称为 `null`，页面不得据此展示伪造昵称。
          nickname: context?.nickname ?? null,
          canModerate: context?.canModerate ?? false,
        },
      }
    }
    return { status: 'guest' }
  }

  function publish() {
    const snapshot = { session: state(), prompt }
    for (const listener of [...listeners]) {
      try {
        listener(snapshot)
      }
      catch {
        // 单个订阅方异常不能阻止其他页面清理旧视图。
      }
    }
  }

  function loadContext(snapshot: Extract<HubSessionSnapshot, { kind: 'member' }>) {
    if (contextGeneration === snapshot.generation) {
      return
    }
    contextGeneration = snapshot.generation
    context = undefined
    const task = client.context()
    contextTasks.set(snapshot.generation, task)
    void task.result.then((result: CommunityResult<{ readonly nickname: string | null, readonly canModerate: boolean }>) => {
      if (contextGeneration !== snapshot.generation || member()?.generation !== snapshot.generation) {
        return
      }
      contextTasks.delete(snapshot.generation)
      if (result.ok) {
        context = { nickname: result.value.nickname, canModerate: result.value.canModerate }
      }
      // 取不到上下文时保持 undefined；页面展示空昵称，且不得推断维护能力。
      // 释放代次标记，让下次需要身份时重新尝试，而不是把一次失败永久钉死。
      if (!result.ok) {
        contextGeneration = undefined
      }
      publish()
    }).catch(() => {
      contextTasks.delete(snapshot.generation)
      if (contextGeneration === snapshot.generation) {
        contextGeneration = undefined
      }
    })
  }

  function resetContext() {
    context = undefined
    contextGeneration = undefined
    for (const task of contextTasks.values()) {
      task.cancel()
    }
    contextTasks.clear()
  }

  function sync() {
    const snapshot = port?.current()
    const generation = snapshot?.kind === 'member' ? snapshot.generation : undefined
    if (generation === observedGeneration) {
      return
    }
    observedGeneration = generation
    resetContext()
    // B6 在换代过程中同步广播；此时 `requestOnce` 会因 transitioning 拒绝。
    // 上下文读取推迟到换代完成后，否则昵称和维护能力永远取不到。
    if (generation !== undefined) {
      void Promise.resolve().then(() => {
        const latest = member()
        if (latest && latest.generation === generation) {
          loadContext(latest)
        }
      })
    }
    // 会话换代时旧提示不再适用；有在途确认时由 login/confirm 流程自行结算。
    if (prompt && !pending) {
      prompt = null
    }
    publish()
  }

  const unsubscribe = port?.onChange(sync)

  function settlePending(result: EnsureSessionResult) {
    const current = pending
    pending = undefined
    loginTask = undefined
    prompt = null
    current?.resolve(result)
    publish()
  }

  function ensureSession(action: IdentityAction): Promise<EnsureSessionResult> {
    if (pending) {
      return Promise.resolve({ status: 'busy' })
    }
    const snapshot = member()
    if (snapshot) {
      loadContext(snapshot)
      return Promise.resolve({ status: 'ready', credential: credentialOf(snapshot) })
    }
    return new Promise((resolve) => {
      pending = { action, resolve }
      prompt = { status: 'prompt', action, description: identityDescriptions[action] }
      publish()
    })
  }

  async function login(): Promise<void> {
    const current = pending
    if (!current || !prompt || prompt.status === 'logging-in') {
      return
    }
    prompt = { status: 'logging-in', action: current.action, description: identityDescriptions[current.action] }
    publish()
    loginTask = session.loginFromIntent()
    const result = await loginTask.result.catch(() => ({ ok: false as const, error: { kind: 'transport' as const } }))
    loginTask = undefined
    if (pending !== current) {
      return
    }
    if (result.ok === false) {
      const error = failure('UNAVAILABLE', result.error.kind === 'unavailable' || result.error.kind === 'transport')
      prompt = { status: 'failed', action: current.action, description: identityDescriptions[current.action], error }
      pending = undefined
      current.resolve({ status: 'failed', error })
      publish()
      return
    }
    if (result.value.kind === 'confirm-identity') {
      // 换号需要用户明确确认，当前没有确认界面；丢弃新凭据并如实失败，不自动采用。
      session.invalidate()
      const error = failure('AUTH_REQUIRED', false)
      prompt = { status: 'failed', action: current.action, description: identityDescriptions[current.action], error }
      pending = undefined
      current.resolve({ status: 'failed', error })
      publish()
      return
    }
    // 登录只回到确认界面；原写动作必须由用户再次确认后才发送。
    settlePending({ status: 'confirm-again' })
  }

  function cancelLogin(): void {
    if (loginTask) {
      loginTask.cancel()
      loginTask = undefined
    }
    if (pending) {
      settlePending({ status: 'cancelled' })
      return
    }
    // 失败分支已经结算了在途确认（`pending` 为空），`prompt` 却停在 `failed`。
    // 用户点「返回」走的就是这里：不清掉这一条，弹层关不掉；而 `ensureSession` 会
    // 因 `prompt` 已存在而返回 `busy`，同一写动作再也触发不了。只在没有在途确认时清，
    // 不会抢走正在进行的那次登录。
    if (prompt) {
      prompt = null
      publish()
    }
  }

  function refreshSession(): Promise<IdentityState> {
    // Hub 不提供“微信账号未变”的本地证明；会话有效性由 B6 代次与 401 终止保证。
    // 这里不额外发请求，避免把 getMe 当成账号校验。
    return Promise.resolve(state())
  }

  function invalidateSession(sessionToken: string): void {
    const snapshot = member()
    if (snapshot && credentialOf(snapshot).sessionToken === sessionToken) {
      session.invalidate()
    }
  }

  function currentCredential(): IdentityCredential | null {
    const snapshot = member()
    return snapshot ? credentialOf(snapshot) : null
  }

  function currentAccount(): string | undefined {
    return member()?.userId
  }

  function getSnapshot(): IdentitySnapshot {
    return { session: state(), prompt }
  }

  function subscribe(listener: (snapshot: IdentitySnapshot) => void): () => void {
    listeners.add(listener)
    listener(getSnapshot())
    sync()
    return () => {
      listeners.delete(listener)
    }
  }

  function dispose() {
    unsubscribe?.()
    resetContext()
    listeners.clear()
  }

  return {
    subscribe,
    getSnapshot,
    currentSession: state,
    currentCredential,
    currentAccount,
    refreshSession,
    invalidateSession,
    ensureSession,
    login,
    cancelLogin,
    context: () => context,
    dispose,
  }
}
