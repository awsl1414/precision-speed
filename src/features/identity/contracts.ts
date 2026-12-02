import type { CloudFailureV1, IdentitySessionData } from '../../../shared/cloud/index.ts'

export interface IdentityCredential {
  readonly sessionToken: string
  readonly expiresAtMs: number
}

export type IdentityAction
  = | 'publish-score'
    | 'withdraw-score'
    | 'withdraw-ranking-score'
    | 'delete-published-history'
    | 'publish-post'
    | 'reply'
    | 'delete-community-content'
    | 'report'
    | 'moderate'

export type IdentityFailure = Readonly<CloudFailureV1['error']>

export type IdentityState
  = | { readonly status: 'guest' | 'logging-in' | 'expired' }
    | { readonly status: 'failed', readonly error: IdentityFailure }
    | { readonly status: 'valid', readonly identity: Readonly<IdentitySessionData> }

export interface IdentityPrompt {
  readonly action: IdentityAction
  readonly status: 'prompt' | 'logging-in' | 'failed'
  readonly description: string
  readonly error?: IdentityFailure
}

export interface IdentitySnapshot {
  readonly session: IdentityState
  readonly prompt: IdentityPrompt | null
}

export type EnsureSessionResult
  = | { status: 'ready', credential: IdentityCredential }
    | { status: 'confirm-again' | 'cancelled' | 'busy' }
    | { status: 'failed', error: IdentityFailure }

/**
 * 页面与社区模块消费的身份面。Hub 身份投影（`hub-identity.ts`）与未装配 Hub 时的
 * 闭锁身份（`closed.ts`）都实现它，页面因此不感知会话来自哪一层。
 * `currentAccount` 是可选的主体标识：Hub 用 UUID；闭锁身份没有主体，返回 undefined。
 */
export interface IdentitySurface {
  readonly ensureSession: (action: IdentityAction) => Promise<EnsureSessionResult>
  readonly currentSession: () => IdentityState
  readonly currentCredential: () => IdentityCredential | null
  readonly currentAccount?: () => string | undefined
  readonly refreshSession: () => Promise<IdentityState>
  readonly invalidateSession: (sessionToken: string) => void
  readonly getSnapshot: () => IdentitySnapshot
  readonly subscribe: (listener: (snapshot: IdentitySnapshot) => void) => () => void
  /** 用户明确发起登录；只恢复确认界面，不自动重放业务动作。 */
  readonly login: () => Promise<void>
  readonly cancelLogin: () => void
}
