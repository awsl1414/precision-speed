import type { CursorPage } from '../../platform/hub/dto.ts'
import type { CommunityClient } from '../community/contracts.ts'
import type { CommunityConfirmationFactory } from '../community/write.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import type { IdentityGate } from '../identity/gate.ts'
import type { AuthorDraftPost, AuthorPostDetail, AuthorPostSummary } from './contracts.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { createHubCommunityReads } from '../community/hub-read.ts'
import { createHubCommunityWriter } from '../community/hub-write.ts'
import { CommunityReadError } from '../community/index.ts'
import { scoreAttachmentUnpublishedNotice } from '../community/score-attachment.ts'
import { closedIdentity } from '../identity/closed.ts'
import { createIdentityGate } from '../identity/gate.ts'
import { createHubCommunityAuthor } from './hub-read.ts'

export interface CommunityAuthorSource {
  readonly mine: (input: { cursor?: string, limit?: number }, token: string) => Promise<CursorPage<AuthorPostSummary>>
  readonly myPost: (postId: string, token: string) => Promise<AuthorPostDetail>
  readonly draftStatus: (draftId: string, token: string) => Promise<{ post: AuthorDraftPost | null }>
}

/**
 * 社区页面的数据来源。后端只有 Hub：门控装配成功时给出 R7 读写与作者投影，
 * 未装配时给闭锁端口（读取即以 `UNAVAILABLE` 失败、会话不可发起、写入被拒），
 * 不存在第二条后端路径，页面只看这里的结论，不按来源分支。
 *
 * 话题、配图与举报各有自己的装配入口（`community-hashtags`、`community-media`
 * 与 `features/moderation/sources.ts`），不从本来源取材。
 */
export interface CommunitySources {
  readonly identity: IdentitySurface
  /**
   * 社区动作的统一登录拦截点：发帖、回复、删除、举报在入口用它校验，
   * 写入器在执行前用同一实例复核。页面不自己判断登录。
   */
  readonly gate: IdentityGate
  readonly reads: CommunityClient
  readonly author: CommunityAuthorSource
  /**
   * 写操作的确认句柄。只负责 `confirm`/`login`/`cancelLogin` 与提交占用，
   * 不转发登录提示：提示是身份面 `snapshot.prompt`，页面直接订阅 `identity`（
   * 见 `useCommunityLoginPrompt`）。经写入器转发会让 `guardOperation` 触发的提示
   * 永远到不了页面，点击就像没反应。
   */
  readonly confirmations: CommunityConfirmationFactory
  /**
   * 社区公开读的游客提升入口，页面只在打开列表页时调用一次。
   *
   * 产品约定游客可浏览社区，但冷启动时会话快照是 `unavailable`，公开读会被拒。
   * 这里把「这一页按无会话游客读」的独立本地决定交给内核；已登录、登录在途或
   * 等待换号确认时内核会拒绝，页面不靠它做身份判断。401、404 或依赖故障后不重试。
   */
  readonly confirmGuestRead: () => void
  /**
   * 测速记录附件当前不可随帖发布时的说明；能力可用时为 `undefined`。
   *
   * 「后端是否接受 imageIds/scoreReport」只有装配层知道，所以由它直接给出结论，
   * 页面不再按来源分支展示（页面只看自己的页面状态）。
   */
  readonly scoreAttachmentNotice: string | undefined
}

/** 未装配 Hub 时的作者读取：与 R7 无会话闭锁同形，页面按既有失败文案呈现。 */
const closedAuthor: CommunityAuthorSource = {
  mine: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
  myPost: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
  draftStatus: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
}

const closedReads: CommunityClient = {
  list: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
  post: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
  replies: () => Promise.reject(new CommunityReadError('UNAVAILABLE')),
}

const closedConfirmations: CommunityConfirmationFactory = () => ({
  confirm: async () => ({ status: 'failed', message: '暂时无法完成操作，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }),
  login: () => {},
  cancelLogin: () => {},
  dispose: () => {},
})

export function createCommunitySources(runtime: typeof hubCommunityRuntime): CommunitySources {
  if (!runtime) {
    return {
      identity: closedIdentity,
      gate: createIdentityGate(closedIdentity),
      reads: closedReads,
      author: closedAuthor,
      confirmations: closedConfirmations,
      confirmGuestRead: () => {},
      scoreAttachmentNotice: undefined,
    }
  }
  const { community, identity, createActionKey, confirmGuestRead } = runtime
  const gate = createIdentityGate(identity)
  return {
    identity,
    gate,
    reads: createHubCommunityReads(community),
    author: createHubCommunityAuthor(community),
    confirmations: createHubCommunityWriter({ client: community, identity, gate, createActionKey }),
    confirmGuestRead,
    // Hub 尚未交付随帖测速记录，带附件的提交必被 422 not_implemented 拒绝（T36 §4）；配图不在其中。
    scoreAttachmentNotice: scoreAttachmentUnpublishedNotice,
  }
}

export const communitySources = createCommunitySources(hubCommunityRuntime)
