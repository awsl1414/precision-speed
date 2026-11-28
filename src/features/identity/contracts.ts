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
