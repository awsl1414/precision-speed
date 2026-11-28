import type { createCommunityMedia, MediaImage, MediaPost, MediaStoreBudget, SanitizedImage } from '../community-media/index.ts'
import type { ReviewFailure } from '../community/contracts.ts'

export const imageReviewWorkKind = 'community.imageReview'

export interface ImageReviewTarget {
  readonly postId: string
  readonly revision: number
  readonly imageId: string
}

interface WorkIdentity extends ImageReviewTarget {
  readonly id: string
  readonly kind: typeof imageReviewWorkKind
  readonly entityId: string
  readonly attempt: number
  readonly deadlineAtMs: number
}

interface ReviewProof {
  readonly traceKey: string
  readonly contentHash: string
}

export type ImageReviewIssueReason = 'invalid' | 'unsupported' | 'rejected' | 'unavailable'

export type ImageReviewWork = WorkIdentity & (
  | { readonly state: 'pending' | 'processing', readonly openId: string, readonly leaseVersion: number, readonly nextRunAtMs: number }
  | { readonly state: 'requesting', readonly leaseVersion: number, readonly contentHash: string, readonly requestedAtMs: number, readonly nextRunAtMs: number }
  | { readonly state: 'waiting', readonly proof: ReviewProof, readonly nextRunAtMs: number }
  | { readonly state: 'done', readonly outcome: ImageReviewIssueReason | 'passed', readonly proof?: ReviewProof, readonly purgeAtMs: number }
  | { readonly state: 'cancelled', readonly purgeAtMs: number }
)

export interface ImageReviewTrace extends ImageReviewTarget {
  readonly id: string
  readonly attempt: number
  readonly contentHash: string
  readonly requestedAtMs: number
  readonly state: 'bound' | 'conflict'
  readonly purgeAtMs: number
}

interface InboxResult {
  readonly version: number
  readonly errorCode: number
  readonly suggest: 'pass' | 'review' | 'risky' | null
}

export interface ImageReviewInboxEntry {
  readonly id: string
  readonly appId: string
  readonly traceId: string
  readonly result: InboxResult
  readonly state: 'pending' | 'conflict' | 'processed' | 'archived'
  readonly conflict?: { readonly result: InboxResult, readonly receivedAtMs: number }
  readonly receivedAtMs: number
  readonly nextRunAtMs: number
  readonly purgeAtMs: number
}

export interface ImageReviewPost extends MediaPost {
  readonly reviewSubmissionDigest?: string
  readonly reviewFailure?: ReviewFailure
}

export interface StageImageReview {
  readonly mode: 'submit' | 'revise' | 'retryUnchanged'
  readonly ownerId: string
  readonly openId: string
  readonly postId: string
  readonly expectedRevision: number
  readonly submittedAtMs: number
  readonly imageIds: readonly string[]
  readonly submissionDigest: string
}

export interface ImageReviewSubmissionTransaction {
  getPost: (postId: string) => Promise<ImageReviewPost | null>
  getImage: (imageId: string) => Promise<MediaImage | null>
  getWork: (id: string) => Promise<ImageReviewWork | null>
  insertWork: (work: ImageReviewWork) => Promise<void>
  putWork: (work: ImageReviewWork) => Promise<void>
}

export interface ImageReviewTransaction extends ImageReviewSubmissionTransaction {
  getTrace: (id: string) => Promise<ImageReviewTrace | null>
  putTrace: (trace: ImageReviewTrace) => Promise<void>
  getInbox: (id: string) => Promise<ImageReviewInboxEntry | null>
  updateInbox: (id: string, update: Pick<ImageReviewInboxEntry, 'state' | 'nextRunAtMs'>) => Promise<void>
  failPost: (input: {
    readonly postId: string
    readonly revision: number
    readonly state: 'rejected' | 'reviewUnavailable'
    readonly reviewFailure: ReviewFailure
  }) => Promise<void>
  publishPost: (input: {
    readonly postId: string
    readonly revision: number
    readonly publishedAtMs: number
    readonly images: readonly (ReviewProof & { readonly imageId: string })[]
  }) => Promise<void>
}

export interface ImageReviewCandidate {
  readonly kind: 'work' | 'inbox'
  readonly id: string
}

export interface ImageReviewStore {
  transaction: <T>(work: (tx: ImageReviewTransaction) => Promise<T>, budget?: MediaStoreBudget) => Promise<T>
  scanDue: (query: { readonly nowMs: number, readonly limit: number }, budget?: MediaStoreBudget) => Promise<readonly ImageReviewCandidate[]>
}

type MediaDerivation = Pick<ReturnType<typeof createCommunityMedia>, 'beginDerivation' | 'commitDerivation'>
type DerivationLease = NonNullable<Awaited<ReturnType<MediaDerivation['beginDerivation']>>>
type DerivedMetadata = Parameters<MediaDerivation['commitDerivation']>[2]

export interface ImageReviewProcessor extends MediaDerivation {
  process: (input: Readonly<DerivationLease>) => Promise<
    | { readonly outcome: 'sanitized', readonly variants: DerivedMetadata }
    | { readonly outcome: 'invalid' | 'unsupported' | 'unavailable' }
  >
}

export interface ImageReviewGateway {
  request: (input: {
    readonly appId: string
    readonly openId: string
    readonly full: SanitizedImage
    readonly stopAtMs: number
  }) => Promise<{ readonly outcome: 'accepted', readonly traceId: string } | { readonly outcome: 'unavailable' }>
}

export interface ImageReviewOptions {
  readonly appId: string
  readonly store: ImageReviewStore
  readonly processor: ImageReviewProcessor
  readonly gateway: ImageReviewGateway
  readonly leaseMs: number
  readonly now?: () => number
}

export type ImageReviewDiagnostic = 'callbackConflict' | 'traceCollision' | 'maintenanceFailed'

export interface ImageReviewBatchReport {
  readonly handled: number
  readonly diagnostics: readonly ImageReviewDiagnostic[]
}
