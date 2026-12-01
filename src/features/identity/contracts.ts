import type { CloudFailureV1, IdentityOperation, IdentityRequestV1, IdentityResponseV1, IdentitySessionData } from '../../../shared/cloud/index.ts'

export interface IdentityCredential {
  readonly sessionToken: string
  readonly expiresAtMs: number
}

export interface IdentityPort {
  request: <Operation extends IdentityOperation>(
    request: IdentityRequestV1<Operation> & { op: Operation },
  ) => Promise<IdentityResponseV1<Operation>>
  readCredential: () => IdentityCredential | null
  writeCredential: (credential: IdentityCredential | null) => void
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
 * 页面与社区模块消费的身份面。旧云 `createIdentityClient` 与 Hub 身份投影都必须
 * 满足这里的方法，页面才能不感知底层是 CloudBase 还是 Hub 会话。
 * `currentAccount` 是可选的主体标识：Hub 用 UUID，旧云没有稳定主体，只能回退昵称。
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
