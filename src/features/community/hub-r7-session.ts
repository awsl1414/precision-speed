import type { HubCommunityPort } from '../../platform/hub/community-port.ts'
import type { HubHttpRequest } from '../../platform/hub/transport.ts'
import type { TopicChoice } from './hub-r7-contract.ts'

export type CommunitySession = { readonly generation: number, readonly kind: 'guest' | 'unavailable' }
  | { readonly generation: number, readonly kind: 'member', readonly userId: string }

/** 写请求负载：话题、图片、附件与普通文字字段同时允许，具体键位仍由宿主白名单限定。 */
export type CommunityRequestBody = Readonly<Record<
  string,
  string | number | readonly string[] | readonly TopicChoice[] | Readonly<Record<string, string | number>>
>>

export interface CommunityHttpRequest extends Omit<HubHttpRequest, 'body'> {
  readonly body?: CommunityRequestBody
}

export type CommunitySessionPort = HubCommunityPort
