import type { CursorPage } from '../../platform/hub/dto.ts'
import type { TopicReference } from './hub-r7-contract.ts'
import type { ScoreReportAttachment } from './score-report.ts'

// 页面消费的社区读取 DTO。它们不是线上形状：`hub-read.ts` 把 Hub 的 `PostSummary`/`PostDetail`
// 投影到这里（概要只展示前两项话题、详情保留全序、缺字段补空集合）。
// 线上 DTO 与守卫在 `hub-r7-contract.ts`，不要在页面与端口之间再加一层等价类型。

export type { TopicReference }

export type CommunityCategory = 'networkExperience' | 'broadbandPlan'

interface PageInput {
  cursor?: string
  limit?: number
}

export interface PostSummary {
  postId: string
  category: CommunityCategory
  title: string
  excerpt: string
  nickname: string
  publishedAtMs: number
  replyCount: number
  topics: readonly TopicReference[]
  moreTopics: number | false
  imageCount: number
  coverImageId?: string
  /** 契约第 6 节的附件快照；不含节点、网络制式、`resultId` 或原报告。概要与详情同形，页面只在详情渲染。 */
  attachment?: ScoreReportAttachment
  mine?: true
}

export interface PostDetail extends PostSummary {
  body: string
  imageIds: readonly string[]
  revision: number
}

export interface ReplyItem {
  replyId: string
  nickname: string
  body: string
  publishedAtMs: number
  mine?: true
}

export interface CommunityClient {
  list: (input?: PageInput & { category?: CommunityCategory }) => Promise<CursorPage<PostSummary>>
  post: (input: { postId: string }, sessionToken?: string) => Promise<PostDetail>
  replies: (input: PageInput & { postId: string }, sessionToken?: string) => Promise<CursorPage<ReplyItem>>
}
