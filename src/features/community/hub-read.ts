import type { CloudErrorCode, CloudPageV1 } from '../../../shared/cloud/index.ts'
import type { CommunityCategory, PostDetail, PostSummary, ReplyItem } from './contracts.ts'
import type { CommunityCursor, CommunityPage, HubCommunityClient } from './hub-r7-client.ts'
import type { Category, PostDetail as HubPostDetail, PostSummary as HubPostSummary, Reply as HubReply } from './hub-r7-contract.ts'
import type { CommunityFailure } from './hub-r7-response.ts'
import { CommunityReadError } from './index.ts'

/**
 * R7 只交付文字字段，不含话题、图片、测速记录。这里把它们投影为空集合，
 * 是为了让迁移页面复用原有展示组件而不伪造数据；Hub 一旦交付这些字段，
 * 应在 R7 合同与这里同步补上，而不是在页面里自行猜测。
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
    topics: [],
    moreTopics: false,
    imageCount: 0,
    ...(summary.mine === true ? { mine: true } : {}),
  }
}

function toDetail(detail: HubPostDetail): PostDetail {
  return { ...toSummary(detail), body: detail.body, imageIds: [], revision: detail.revision }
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

const errorCodes: Record<CommunityFailure['code'], CloudErrorCode> = {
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
}

export function toReadError(failure: CommunityFailure): CommunityReadError {
  return new CommunityReadError(errorCodes[failure.code])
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
  readonly list: (input?: { category?: CommunityCategory, cursor?: string, limit?: number }) => Promise<CloudPageV1<PostSummary>>
  readonly post: (input: { postId: string }, sessionToken?: string) => Promise<PostDetail>
  readonly replies: (input: { postId: string, cursor?: string, limit?: number }, sessionToken?: string) => Promise<CloudPageV1<ReplyItem>>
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
