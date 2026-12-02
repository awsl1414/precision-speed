import type { AuthorDraftPost, AuthorPostDetail, CommunityAuthorDataByOperation } from '../../../shared/cloud/community-author.ts'
import type { CommunityClient } from '../community/contracts.ts'
import type { CommunityConfirmationFactory } from '../community/write.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { createHubCommunityReads } from '../community/hub-read.ts'
import { createHubCommunityWriter } from '../community/hub-write.ts'
import { createCommunityClient } from '../community/index.ts'
import { scoreAttachmentUnpublishedNotice } from '../community/score-attachment.ts'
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
 * 话题、媒体、测速记录不在 R7 内；依赖它们的页面/组件仍直接使用 `cloudRuntime`，
 * 不从这里取材，也不应据此认为它们已迁移。举报与维护已迁至 Hub，但走独立的
 * `features/moderation/sources.ts`，同样不从本来源取材。
 */
export interface CommunitySources {
  readonly identity: IdentitySurface
  readonly reads: CommunityClient
  readonly author: CommunityAuthorSource
  readonly confirmations: CommunityConfirmationFactory
  /** 为 true 时本来源只投影 R7 已交付字段：图片读取不经旧云媒体，附件在提交前另作说明。 */
  readonly hub: boolean
  /**
   * 测速记录附件当前不可随帖发布时的说明；能力可用时为 `undefined`。
   *
   * 「后端是否接受 imageIds/scoreReport」只有装配层知道，所以由它直接给出结论，
   * 页面不再按来源分支展示（页面只看自己的页面状态）。
   */
  readonly scoreAttachmentNotice: string | undefined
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
      // 旧云是否接受附件取决于部署开关，前端不预先断言不可用。
      scoreAttachmentNotice: undefined,
    }
  }
  const { community, identity, createActionKey } = runtime
  return {
    identity,
    reads: createHubCommunityReads(community),
    author: createHubCommunityAuthor(community),
    confirmations: createHubCommunityWriter({ client: community, identity, createActionKey }),
    hub: true,
    // Hub 尚未交付随帖测速记录，带附件的提交必被 422 not_implemented 拒绝（T36 §4）；配图不在其中。
    scoreAttachmentNotice: scoreAttachmentUnpublishedNotice,
  }
}

export const communitySources = createCommunitySources(hubCommunityRuntime)
