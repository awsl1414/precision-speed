import type { HubHttpRequest, HubHttpResponse, HubTask } from '../../platform/hub/transport.ts'

export type CommunitySession = { readonly generation: number, readonly kind: 'guest' | 'unavailable' }
  | { readonly generation: number, readonly kind: 'member', readonly userId: string }

export interface CommunityHttpRequest extends Omit<HubHttpRequest, 'body'> {
  readonly body?: Readonly<Record<string, string | number>>
}

export interface CommunitySessionPort {
  readonly appBase: string
  readonly environment: string
  readonly current: () => CommunitySession
  readonly onChange: (listener: () => void) => () => void
  readonly requestOnce: (session: CommunitySession, request: CommunityHttpRequest) => HubTask<HubHttpResponse>
  readonly invalidateUnauthorized: (session: CommunitySession) => void
}
