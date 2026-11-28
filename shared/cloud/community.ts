import type { ScoreReportV1 } from '../../server/modules/ranking/model.ts'
import type { AuthorScoreAttachment } from './community-author.ts'
import type { CloudMutationV1, CloudPageV1, CloudRequestV1, CloudResponseV1 } from './index.ts'
import type { TopicReference, TopicSubmission } from './topics.ts'

type CommunityCategory = 'networkExperience' | 'broadbandPlan'

interface PageInput {
  cursor?: string
  limit?: number
}

type PostSubmissionInput = {
  draftId: string
  category: CommunityCategory
  title: string
  body: string
  imageIds: readonly string[]
  scoreReport?: ScoreReportV1
  topics?: readonly TopicSubmission[]
} & (
  | { postId?: never, expectedRevision?: never, reuseConfirmedAttachment?: never, retryUnchanged?: never }
  | { postId: string, expectedRevision: number, reuseConfirmedAttachment?: true, retryUnchanged?: true }
)

interface PostSummaryData {
  postId: string
  category: CommunityCategory
  title: string
  excerpt: string
  nickname: string
  publishedAtMs: number
  replyCount: number
  topics: readonly TopicReference[]
  moreTopics: false | number
  imageCount: number
  coverImageId?: string
  mine?: true
}

interface ReplyData {
  replyId: string
  nickname: string
  body: string
  publishedAtMs: number
  mine?: true
}

export interface CommunityInputByOperation {
  'community.list': PageInput & { category?: CommunityCategory }
  'community.post': { postId: string }
  'community.replies': PageInput & { postId: string }
  'community.submitPost': PostSubmissionInput
  'community.createReply': { postId: string, body: string }
  'community.deletePost': { postId: string, expectedRevision: number, unpublishedOnly?: true }
  'community.deleteReply': { replyId: string }
}

export interface CommunityDataByOperation {
  'community.list': CloudPageV1<PostSummaryData>
  'community.post': PostSummaryData & { body: string, imageIds: readonly string[], revision: number, attachment?: AuthorScoreAttachment }
  'community.replies': CloudPageV1<ReplyData>
  'community.submitPost': { postId: string, revision: number, submittedAtMs: number } & (
    { state: 'published', publishedAtMs: number } | { state: 'pending', publishedAtMs?: never }
  )
  'community.createReply': { reply: ReplyData, replyCount: number }
  'community.deletePost': { removed: true }
  'community.deleteReply': { removed: true }
}

export type CommunityOperation = keyof CommunityInputByOperation
export type CommunityMutationOperation = 'community.submitPost' | 'community.createReply' | 'community.deletePost' | 'community.deleteReply'

export type CommunityRequestV1<Operation extends CommunityOperation = CommunityOperation> = {
  [Op in Operation]: CloudRequestV1<Op, CommunityInputByOperation[Op]>
    & (Op extends CommunityMutationOperation ? { sessionToken: string, mutation: CloudMutationV1 } : { mutation?: never })
}[Operation]

export type CommunityResponseV1<Operation extends CommunityOperation = CommunityOperation> = CloudResponseV1<CommunityDataByOperation[Operation]>
