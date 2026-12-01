import type { HubCommunityPort } from '../../platform/hub/community-port.ts'
import type { HubHttpRequest } from '../../platform/hub/transport.ts'

export type CommunitySession = { readonly generation: number, readonly kind: 'guest' | 'unavailable' }
  | { readonly generation: number, readonly kind: 'member', readonly userId: string }

export interface CommunityHttpRequest extends Omit<HubHttpRequest, 'body'> {
  readonly body?: Readonly<Record<string, string | number>>
}

export type CommunitySessionPort = HubCommunityPort
