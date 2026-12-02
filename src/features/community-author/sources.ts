import type { AuthorDraftPost, AuthorPostDetail, CommunityAuthorDataByOperation } from '../../../shared/cloud/community-author.ts'
import type { CommunityClient } from '../community/contracts.ts'
import type { CommunityConfirmationFactory } from '../community/write.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { createHubCommunityReads } from '../community/hub-read.ts'
import { createHubCommunityWriter } from '../community/hub-write.ts'
import { createCommunityClient } from '../community/index.ts'
import { createCommunityWriter } from '../community/write.ts'
import { createHubCommunityAuthor } from './hub-read.ts'
import { communityAuthor } from './runtime.ts'

export interface CommunityAuthorSource {
  readonly mine: (input: { cursor?: string, limit?: number }, token: string) => Promise<CommunityAuthorDataByOperation['community.mine']>
  readonly myPost: (postId: string, token: string) => Promise<AuthorPostDetail>
  readonly draftStatus: (draftId: string, token: string) => Promise<{ post: AuthorDraftPost | null }>
}

/**
 * 社区页面的数据来源选择。门控开启时走 Hub R7，关闭时保持原 cloudRuntime，
 * 不存在“写到一半”的混合装配。
 *
 * 话题、媒体、测速记录、举报、维护不在 R7 内；依赖它们的页面/组件仍直接使用
 * `cloudRuntime`，不从这里取材，也不应据此认为它们已迁移。
 */
export interface CommunitySources {
  readonly identity: IdentitySurface
  readonly reads: CommunityClient
  readonly author: CommunityAuthorSource
  readonly confirmations: CommunityConfirmationFactory
  /** 为 true 时页面必须隐藏只属于旧云的富内容入口（举报、图片、话题、测速记录）。 */
  readonly hub: boolean
}

const legacyAuthor: CommunityAuthorSource = {
  mine: (input, token) => communityAuthor.mine(input, token),
  myPost: (postId, token) => communityAuthor.myPost(postId, token),
  draftStatus: (draftId, token) => communityAuthor.draftStatus(draftId, token),
}

export function createCommunitySources(runtime: typeof hubCommunityRuntime): CommunitySources {
  if (!runtime) {
    const { identity } = cloudRuntime
    return {
      identity,
      reads: createCommunityClient(cloudRuntime.call),
      author: legacyAuthor,
      confirmations: createCommunityWriter(identity, cloudRuntime.call),
      hub: false,
    }
  }
  const { community, identity, createActionKey } = runtime
  return {
    identity,
    reads: createHubCommunityReads(community),
    author: createHubCommunityAuthor(community),
    confirmations: createHubCommunityWriter({ client: community, identity, createActionKey }),
    hub: true,
  }
}

export const communitySources = createCommunitySources(hubCommunityRuntime)
