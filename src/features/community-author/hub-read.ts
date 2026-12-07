import type { CommunityCursor, HubCommunityClient } from '../community/hub-r7-client.ts'
import type { AuthorDetail, AuthorSummary } from '../community/hub-r7-contract.ts'
import type { CommunityFailure } from '../community/hub-r7-response.ts'
import type { AuthorDraftPost, AuthorPostDetail, AuthorPostSummary } from './contracts.ts'
import { toReadError } from '../community/hub-read.ts'
import { CommunityReadError } from '../community/index.ts'

/**
 * R7 的作者投影没有话题；图片按 B3 只对有图版给 `imageIds`（待审与失败版），
 * 为了让迁移页面继续复用原有展示与草稿逻辑，话题投影为空集合。
 * `imageCount` 必须与 `imageIds.length` 一致，否则旧组件会把空图片当成
 * “有 N 张图但加载失败”；没有 `imageIds` 的版（公开、下架）就是 0。
 * 附件随详情原样投影：作者页按它渲染自己贴的成绩，摘要列表不展示所以不投影。
 */
function toSummary(summary: AuthorSummary): AuthorPostSummary {
  return {
    postId: summary.postId,
    title: summary.title,
    revision: summary.revision,
    submittedAtMs: summary.submittedAtMs,
    state: summary.state,
    imageCount: 0,
  }
}

function toDetail(detail: AuthorDetail): AuthorPostDetail {
  if (detail.state === 'takenDown') {
    return {
      postId: detail.postId,
      title: detail.title,
      revision: detail.revision,
      submittedAtMs: detail.submittedAtMs,
      state: 'takenDown',
    }
  }
  const imageIds = detail.imageIds ?? []
  const base = {
    postId: detail.postId,
    title: detail.title,
    revision: detail.revision,
    submittedAtMs: detail.submittedAtMs,
    category: detail.category,
    body: detail.body,
    imageCount: imageIds.length,
    imageIds,
    topics: [] as readonly never[],
    // 作者页的附件区块按这一项渲染（`mine.vue`）；不投影就是空白，用户看不到自己贴的成绩。
    ...(detail.attachment ? { attachment: detail.attachment } : {}),
  }
  if (detail.state === 'published') {
    // 合同要求已发布详情带发布时间；守卫已保证存在，这里显式失败而不是补造。
    if (detail.publishedAtMs === undefined) {
      throw new CommunityReadError('UNAVAILABLE')
    }
    return { ...base, state: 'published', publishedAtMs: detail.publishedAtMs }
  }
  return {
    ...base,
    // `pending`、`rejected` 与 `reviewUnavailable` 都按该版自己的图片投影。
    state: detail.state,
    issues: detail.issues ?? [],
    ...(detail.revisionDraft ? { revisionDraft: detail.revisionDraft } : {}),
  }
}

function draftPost(value: { readonly postId: string, readonly revision: number, readonly submittedAtMs: number, readonly state: AuthorDraftPost['state'], readonly publishedAtMs?: number }): AuthorDraftPost {
  return {
    postId: value.postId,
    revision: value.revision,
    submittedAtMs: value.submittedAtMs,
    state: value.state,
    ...(value.state === 'published' && value.publishedAtMs !== undefined ? { publishedAtMs: value.publishedAtMs } : {}),
  } as AuthorDraftPost
}

async function unwrap<T>(task: { result: Promise<{ ok: true, value: T } | { ok: false, error: CommunityFailure }> }): Promise<T> {
  const result = await task.result
  if (!result.ok) {
    throw toReadError(result.error)
  }
  return result.value
}

/** 页面游标是不透明字符串；R7 句柄在这里做有界映射，和社区读取同一策略。 */
function createCursorBridge() {
  const handles = new Map<string, CommunityCursor>()
  let sequence = 0
  return {
    toHandle(cursor: string | undefined) {
      return cursor === undefined ? undefined : handles.get(cursor)
    },
    fromHandle(next: CommunityCursor | null): string | null {
      if (next === null) {
        return null
      }
      const token = `hub-author-cursor-${++sequence}`
      handles.set(token, next)
      if (handles.size > 64) {
        const oldest = handles.keys().next().value
        if (oldest !== undefined) {
          handles.delete(oldest)
        }
      }
      return token
    },
  }
}

export interface HubCommunityAuthor {
  readonly mine: (input: { cursor?: string, limit?: number }, sessionToken: string) => Promise<{ items: AuthorPostSummary[], nextCursor: string | null, asOfMs: number }>
  readonly myPost: (postId: string, sessionToken: string) => Promise<AuthorPostDetail>
  readonly draftStatus: (draftId: string, sessionToken: string) => Promise<{ post: AuthorDraftPost | null }>
}

/**
 * 作者读取同样不接受页面自带令牌：`sessionToken` 仅为兼容旧调用签名，
 * 成员投影由 B6 会话代次决定；无会话时 R7 返回 AUTH_REQUIRED。
 */
export function createHubCommunityAuthor(client: HubCommunityClient): HubCommunityAuthor {
  const cursors = createCursorBridge()
  return {
    async mine({ cursor, limit } = {}) {
      const handle = cursors.toHandle(cursor)
      if (cursor !== undefined && !handle) {
        throw new CommunityReadError('CURSOR_INVALID')
      }
      const page = await unwrap(client.mine({
        ...(handle ? { cursor: handle } : {}),
        ...(limit === undefined ? {} : { limit }),
      }))
      return { items: page.items.map(toSummary), nextCursor: cursors.fromHandle(page.nextCursor), asOfMs: page.asOfMs }
    },
    async myPost(postId) {
      return toDetail(await unwrap(client.myPost(postId)))
    },
    async draftStatus(draftId) {
      const value = await unwrap(client.draftStatus(draftId))
      return { post: value.post === null ? null : draftPost(value.post) }
    },
  }
}
