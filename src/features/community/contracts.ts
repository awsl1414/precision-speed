import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudPageV1 } from '../../../shared/cloud/index.ts'
import type { TopicReference } from '../../../shared/cloud/topics.ts'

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
  mine?: true
}

export interface PostDetail extends PostSummary {
  body: string
  imageIds: readonly string[]
  revision: number
  attachment?: AuthorScoreAttachment
}

export interface ReplyItem {
  replyId: string
  nickname: string
  body: string
  publishedAtMs: number
  mine?: true
}

export interface CommunityClient {
  list: (input?: PageInput & { category?: CommunityCategory }) => Promise<CloudPageV1<PostSummary>>
  post: (input: { postId: string }, sessionToken?: string) => Promise<PostDetail>
  replies: (input: PageInput & { postId: string }, sessionToken?: string) => Promise<CloudPageV1<ReplyItem>>
}
