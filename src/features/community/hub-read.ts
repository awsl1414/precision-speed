import type { CursorPage } from '../../platform/hub/dto.ts'
import type { HubFailureCode } from '../../platform/hub/failure.ts'
import type { CommunityCategory, PostDetail, PostSummary, ReplyItem } from './contracts.ts'
import type { CommunityCursor, CommunityPage, HubCommunityClient } from './hub-r7-client.ts'
import type { Category, PostDetail as HubPostDetail, PostSummary as HubPostSummary, Reply as HubReply } from './hub-r7-contract.ts'
import type { CommunityFailure } from './hub-r7-response.ts'
import { CommunityReadError } from './index.ts'

/**
 * R7 只交付文字字段，话题由 B2 投影（概要前两项加剩余数、详情全序），图片由 B3 投影
 * （概要 `imageCount`/`coverImageId`、公开详情有序 `imageIds`），成绩附件由 B4 投影
 * （可选 `attachment`，概要与详情同形）。缺字段只是没交付，不在这里补造：概要用 0 表示无图，
 * 详情用空集合。这里逐字段拷贝，响应里未登记的字段到此为止，不进页面 DTO。
 */
function toSummary(summary: HubPostSummary): PostSummary {
  return {
    postId: summary.postId,
    category: summary.category,
    title: summary.title,
    excerpt: summary.excerpt,
    nickname: summary.nickname,
    publishedAtMs: summary.publishedAtMs,
    replyCount: summary.replyCount,
    topics: (summary.topics ?? []).map(({ topicId, name }) => ({ topicId, name })),
    // 页面用 `false` 表示没有更多话题，Hub 用 0；这里做一次性归一，不伪造缺项。
    moreTopics: summary.remainingTopicCount ? summary.remainingTopicCount : false,
    imageCount: summary.imageCount ?? 0,
    ...(summary.coverImageId === undefined ? {} : { coverImageId: summary.coverImageId }),
    // 附件快照是契约内的可选投影；概要与详情都带，页面只在详情渲染。
    ...(summary.attachment === undefined ? {} : { attachment: summary.attachment }),
    ...(summary.mine === true ? { mine: true } : {}),
  }
}

function toDetail(detail: HubPostDetail): PostDetail {
  return { ...toSummary(detail), body: detail.body, imageIds: detail.imageIds ?? [], revision: detail.revision }
}

function toReply(reply: HubReply): ReplyItem {
  return {
    replyId: reply.replyId,
    nickname: reply.nickname,
    body: reply.body,
    publishedAtMs: reply.publishedAtMs,
    ...(reply.mine === true ? { mine: true } : {}),
  }
}

/** Hub 失败原因到页面原因码的唯一映射；举报等其它 Hub 端口复用同一张表。 */
export const hubErrorCodes: Record<CommunityFailure['code'], HubFailureCode> = {
  UNAVAILABLE: 'UNAVAILABLE',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  SESSION_CHANGED: 'AUTH_REQUIRED',
  CANCELLED: 'UNAVAILABLE',
  PROTOCOL: 'UNAVAILABLE',
  BAD_REQUEST: 'BAD_REQUEST',
  CURSOR_INVALID: 'CURSOR_INVALID',
  CONFLICT: 'CONFLICT',
  REQUEST_EXPIRED: 'REQUEST_EXPIRED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  REVIEW_UNAVAILABLE: 'REVIEW_UNAVAILABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
}

export function toReadError(failure: CommunityFailure): CommunityReadError {
  return new CommunityReadError(hubErrorCodes[failure.code])
}

/** 页面分页控件只认识字符串游标；R7 游标是不透明句柄，这里做一层有界映射。 */
function createCursorBridge() {
  const handles = new Map<string, CommunityCursor>()
  let sequence = 0
  return {
    toHandle(cursor: string | undefined): CommunityCursor | undefined {
      return cursor === undefined ? undefined : handles.get(cursor)
    },
    fromHandle(next: CommunityCursor | null): string | null {
      if (next === null) {
        return null
      }
      const token = `hub-cursor-${++sequence}`
      handles.set(token, next)
      // 只保留最近若干页，避免长时间浏览后无限增长。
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

async function unwrap<T>(task: { result: Promise<{ ok: true, value: T } | { ok: false, error: CommunityFailure }> }): Promise<T> {
  const result = await task.result
  if (!result.ok) {
    throw toReadError(result.error)
  }
  return result.value
}

export interface HubCommunityReads {
  readonly list: (input?: { category?: CommunityCategory, cursor?: string, limit?: number }) => Promise<CursorPage<PostSummary>>
  readonly post: (input: { postId: string }, sessionToken?: string) => Promise<PostDetail>
  readonly replies: (input: { postId: string, cursor?: string, limit?: number }, sessionToken?: string) => Promise<CursorPage<ReplyItem>>
}

/**
 * 把 R7 读取投影成页面已有的 `CommunityClient` 形状。`sessionToken` 参数只为兼容
 * 旧调用签名而保留；R7 的成员投影由 B6 会话代次决定，页面不能自带令牌。
 */
export function createHubCommunityReads(client: HubCommunityClient): HubCommunityReads {
  const cursors = createCursorBridge()
  return {
    async list({ category, cursor, limit } = {}) {
      const handle = cursors.toHandle(cursor)
      if (cursor !== undefined && !handle) {
        throw new CommunityReadError('CURSOR_INVALID')
      }
      const page: CommunityPage<HubPostSummary> = await unwrap(client.list({
        ...(category === undefined ? {} : { category: category as Category }),
        ...(handle ? { cursor: handle } : {}),
        ...(limit === undefined ? {} : { limit }),
      }))
      return { items: page.items.map(toSummary), nextCursor: cursors.fromHandle(page.nextCursor), asOfMs: page.asOfMs }
    },
    async post({ postId }) {
      return toDetail(await unwrap(client.post(postId)))
    },
    async replies({ postId, cursor, limit }) {
      const handle = cursors.toHandle(cursor)
      if (cursor !== undefined && !handle) {
        throw new CommunityReadError('CURSOR_INVALID')
      }
      const page: CommunityPage<HubReply> = await unwrap(client.replies(postId, {
        ...(handle ? { cursor: handle } : {}),
        ...(limit === undefined ? {} : { limit }),
      }))
      return { items: page.items.map(toReply), nextCursor: cursors.fromHandle(page.nextCursor), asOfMs: page.asOfMs }
    },
  }
}
