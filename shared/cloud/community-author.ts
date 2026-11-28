import type { CloudIssueV1, CloudPageV1, CloudRequestV1, CloudResponseV1 } from './index.ts'
import type { TopicReference, TopicSubmission } from './topics.ts'

interface AuthorPostVersion {
  postId: string
  revision: number
  submittedAtMs: number
}

interface AuthorPostIdentity extends AuthorPostVersion {
  title: string
}

export interface TakenDownAuthorPost extends AuthorPostIdentity {
  state: 'takenDown'
}

type PrivateState = 'pending' | 'rejected' | 'reviewUnavailable'
type VisibleState = 'published' | PrivateState

interface AuthorImageSummary {
  imageCount: number
  coverImageId?: string
}

export type AuthorPostSummary = TakenDownAuthorPost | (AuthorPostIdentity & AuthorImageSummary & { state: VisibleState })

export interface AuthorScoreAttachment {
  nodeLabel: string
  source: 'userShared'
  downloadBps: number
  uploadBps: number
  latencyMs: number
  networkType: 'wifi' | '2g' | '3g' | '4g' | '5g' | 'unknown'
}

interface AuthorPostContent extends AuthorPostIdentity, AuthorImageSummary {
  category: 'networkExperience' | 'broadbandPlan'
  body: string
  imageIds: readonly string[]
  attachment?: AuthorScoreAttachment
}

export type AuthorPostDetail = TakenDownAuthorPost | (AuthorPostContent & (
  { state: 'published', publishedAtMs: number, topics: readonly TopicReference[] }
  | ({ topics: readonly (TopicReference | TopicSubmission)[] } & (
    { state: 'pending' }
    | {
      state: 'rejected' | 'reviewUnavailable'
      issues: readonly CloudIssueV1[]
      revisionDraft?: { draftId: string }
    }
  ))
))

export type AuthorDraftPost = AuthorPostVersion & (
  { state: 'published', publishedAtMs: number }
  | { state: PrivateState | 'takenDown' }
)

export interface CommunityAuthorInputByOperation {
  'community.mine': { cursor?: string, limit?: number }
  'community.myPost': { postId: string }
  'community.draftStatus': { draftId: string }
}

export interface CommunityAuthorDataByOperation {
  'community.mine': CloudPageV1<AuthorPostSummary>
  'community.myPost': AuthorPostDetail
  'community.draftStatus': { post: AuthorDraftPost | null }
}

export type CommunityAuthorOperation = keyof CommunityAuthorInputByOperation

export type CommunityAuthorRequestV1<Operation extends CommunityAuthorOperation = CommunityAuthorOperation> = {
  [Op in Operation]: CloudRequestV1<Op, CommunityAuthorInputByOperation[Op]> & { sessionToken: string, mutation?: never }
}[Operation]

export type CommunityAuthorResponseV1<Operation extends CommunityAuthorOperation = CommunityAuthorOperation>
  = CloudResponseV1<CommunityAuthorDataByOperation[Operation]>
