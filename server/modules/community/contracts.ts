import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CommunityDataByOperation } from '../../../shared/cloud/community.ts'
import type { TopicReference } from '../../../shared/cloud/topics.ts'
import type { StageImageReview } from '../community-media-review/index.ts'
import type { createCommunityMedia } from '../community-media/index.ts'
import type { TopicApproval, TopicReviewDependencies, TopicTransaction } from '../community-topics/index.ts'
import type { ValidatedScoreReport } from '../ranking/index.ts'

export type CommunityCategory = 'networkExperience' | 'broadbandPlan'

export interface CommunityActor {
  userId: string
  nickname: string
}

export interface CommunityMutation {
  requestId: string
  startedAtMs: number
}

export interface CommunityIssue {
  field: string
  reason: string
  index?: number
}

type CommunityErrorCode = 'BAD_REQUEST' | 'AUTH_REQUIRED' | 'NOT_FOUND' | 'CONFLICT'
  | 'REQUEST_EXPIRED' | 'CURSOR_INVALID' | 'CONTENT_REJECTED' | 'REVIEW_UNAVAILABLE' | 'UNAVAILABLE'
  | 'INVALID_SCORE' | 'MEDIA_INVALID' | 'UPLOAD_EXPIRED' | 'RATE_LIMITED'

export class CommunityError extends Error {
  readonly code: CommunityErrorCode
  readonly retryable: boolean
  readonly issues?: readonly CommunityIssue[]

  constructor(code: CommunityErrorCode, issues?: readonly CommunityIssue[]) {
    super(code)
    this.code = code
    this.retryable = code === 'REVIEW_UNAVAILABLE' || code === 'UNAVAILABLE'
    if (issues) {
      this.issues = issues
    }
  }
}

export interface ReviewFailure {
  code: 'CONTENT_REJECTED' | 'REVIEW_UNAVAILABLE'
  issues: readonly CommunityIssue[]
}

export interface ImageReviewPublication {
  readonly revision: number
  readonly images: readonly { readonly imageId: string, readonly contentDigest: string }[]
  readonly attachment: boolean
}

export interface PostRecord {
  postId: string
  ownerId: string
  draftId?: string
  nickname: string
  category: CommunityCategory
  title: string
  body: string
  submittedAtMs: number
  publishedAtMs?: number
  deletedAtMs?: number
  replyCount: number
  revision: number
  state: 'pending' | 'published' | 'rejected' | 'reviewUnavailable' | 'takenDown' | 'deleted'
  reviewFailure?: ReviewFailure
  reviewSubmissionDigest?: string
  reviewTopicApproval?: TopicApproval
  reviewPublication?: ImageReviewPublication
  imageIds?: readonly unknown[]
  topics?: readonly unknown[]
  topicSubmissionDigest?: string
  attachment?: unknown
  confirmedScoreDigest?: string
  retryScoreReport?: unknown
}

export interface ReplyRecord {
  replyId: string
  postId: string
  ownerId: string
  nickname: string
  body: string
  publishedAtMs: number
  state: 'published' | 'takenDown' | 'deleted'
  deletedAtMs?: number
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
  moreTopics: false | number
  imageCount: number
  coverImageId?: string
  mine?: true
}

export interface PostDetail extends PostSummary {
  body: string
  imageIds: readonly string[]
  attachment?: AuthorScoreAttachment
  revision: number
}

export interface ReplyItem {
  replyId: string
  nickname: string
  body: string
  publishedAtMs: number
  mine?: true
}

export interface CreatedReply {
  reply: ReplyItem
  replyCount: number
}

export type PostSubmission = CommunityDataByOperation['community.submitPost']

export interface CommunityPage<T> {
  items: T[]
  nextCursor: string | null
  asOfMs: number
}

export type PublicationSortTuple = readonly [publishedAtMs: number, id: string]

export interface PublicationScan {
  asOfMs: number
  after: PublicationSortTuple | null
  limit: number
}

export interface PublicationCandidates {
  tuples: readonly PublicationSortTuple[]
  hasMore: boolean
}

export interface MutationReceipt {
  payloadDigest: string
  purgeAtMs: number
  result: { targetId: string } | { reviewFailure: ReviewFailure }
}

export interface CommunityReader {
  getPost: (postId: string) => Promise<PostRecord | null>
  getReply: (replyId: string) => Promise<ReplyRecord | null>
}

export interface CommunityStore extends CommunityReader {
  // 帖子按公开时间及主键倒序，回复正序。严格跳过 after，应用查询筛选和时间上限，在 limit 之外仍有候选时设置 hasMore。
  // 点读必须反映已提交的删除和下架，避免过期索引泄漏已移除内容。
  scanPosts: (query: PublicationScan & { category?: CommunityCategory }) => Promise<PublicationCandidates>
  scanReplies: (query: PublicationScan & { postId: string }) => Promise<PublicationCandidates>
}

export interface CommunityTransaction extends CommunityReader {
  topics?: TopicTransaction
  images?: {
    bind: (input: Parameters<ReturnType<typeof createCommunityMedia>['bindPostImages']>[1]) => Promise<void>
    stage: (input: Omit<StageImageReview, 'openId'>) => Promise<void>
    cancel: (post: { postId: string, revision: number, imageIds: readonly string[] }, atMs: number) => Promise<void>
  }
  confirmScoreAttachment?: (score: ValidatedScoreReport, ownerId: string, acceptedAtMs: number, newAttachment: boolean) => Promise<void>
  getReceipt: (key: string) => Promise<MutationReceipt | null>
  putReceipt: (key: string, receipt: MutationReceipt) => Promise<void>
  putPost: (post: PostRecord) => Promise<void>
  putReply: (reply: ReplyRecord) => Promise<void>
}

export interface CommunityDependencies {
  store: CommunityStore
  topics?: TopicReviewDependencies
  imagesEnabled?: boolean
  validateScoreAttachment?: (report: unknown, acceptedAtMs: number) => ValidatedScoreReport
  readPublishedContent?: (post: PostRecord) => Promise<{ imageIds: readonly string[], attachment?: AuthorScoreAttachment } | null>
  // 点读（包括不存在的键）与写入须可串行化，冲突可有限重跑回调。帖子、回复和回执必须全部提交或全部回滚。
  runTransaction: <T>(work: (transaction: CommunityTransaction) => Promise<T>) => Promise<T>
  now: () => number
  // 审核端口在事务外运行。适配层应配置超时，并把平台结果收敛为业务审核结论。
  reviewText: (actor: CommunityActor, input: { kind: 'postTitle' | 'postBody' | 'replyBody', text: string }) => Promise<'pass' | 'rejected' | 'unavailable'>
  cursorSigningKey: Uint8Array
}
