import type { CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { CommunityImageMime, CommunityImageVariant, CommunityImageView } from '../../../shared/cloud/media.ts'

const minute = 60_000
export const mediaLimits = {
  imageCount: 9,
  maxUploadBytes: 20_000_000,
  policyMs: 5 * minute,
  uploadLeaseMs: 15 * minute,
  readyMs: 24 * 60 * minute,
  grantMs: 90_000,
  orphanGraceMs: 24 * 60 * minute,
  metadataRetentionMs: 48 * 60 * minute,
  maxFullBytes: 5 * 1024 * 1024,
} as const

export type MediaErrorCode = 'BAD_REQUEST' | 'AUTH_REQUIRED' | 'NOT_FOUND' | 'CONFLICT' | 'MEDIA_INVALID' | 'UPLOAD_EXPIRED' | 'UNAVAILABLE'

export class MediaError extends Error {
  readonly code: MediaErrorCode
  readonly retryable: boolean
  readonly issues?: readonly CloudIssueV1[]

  constructor(code: MediaErrorCode, issues?: readonly CloudIssueV1[]) {
    super(code)
    this.code = code
    this.retryable = code === 'UNAVAILABLE'
    this.issues = issues
  }
}

export type MediaObjectKind = 'staging' | 'sealed' | 'derived'

export function mediaObjectKey(kind: MediaObjectKind, id: string): string {
  return `community-media/${kind}/${id}`
}

export function isMediaObjectKey(key: string): boolean {
  return !/\s/.test(key)
    && /^community-media\/(?:(?:staging|sealed)\/[\w-]{1,128}|derived\/[\w-]{1,128}\/(?:full|thumb))$/.test(key)
}

export interface ObjectMetadata {
  readonly sizeBytes: number
  readonly etag: string
}

export interface SealedImage extends ObjectMetadata {
  readonly key: string
}

export interface ImageBinding {
  readonly postId: string
  readonly revision: number
}

export interface SanitizedImage {
  readonly key: string
  readonly mime: 'image/jpeg' | 'image/png'
  readonly sizeBytes: number
  readonly contentDigest: string
}

export type SanitizedVariants = Readonly<Record<CommunityImageVariant, SanitizedImage>>

interface ImageIdentity {
  readonly imageId: string
  readonly ownerId: string
  readonly draftId: string
  readonly localImageId: string
}

interface UploadImage extends ImageIdentity {
  readonly stagingKey: string
  readonly sizeBytes: number
  readonly mime: CommunityImageMime
  readonly uploadUntilMs: number
}

export interface ReservedImage extends UploadImage {
  readonly state: 'reserved'
  readonly cleanupAtMs: number
}

export interface ReadyImage extends UploadImage {
  readonly state: 'ready'
  readonly cleanupAtMs: number
  readonly sealed: SealedImage
}

export interface DerivationLease {
  readonly attemptId: string
  readonly writeUntilMs: number
}

export interface BoundImage extends ImageIdentity {
  readonly state: 'bound'
  readonly binding: ImageBinding
  readonly cleanupAtMs: null
  readonly sealed: SealedImage | null
  readonly variants?: SanitizedVariants
  readonly derivation?: DerivationLease
}

export interface RetiredImage extends ImageIdentity {
  readonly state: 'retired'
  readonly reason: 'cancelled' | 'expired' | 'removed'
  readonly cleanupAtMs: number
}

export type MediaImage = ReservedImage | ReadyImage | BoundImage | RetiredImage

export interface DraftSlot {
  readonly localImageId: string
  readonly imageId: string
}

interface ObjectCleanup {
  readonly key: string
  readonly cleanupAtMs: number | null
  readonly cleanupLease?: { readonly id: string, readonly untilMs: number }
  readonly failures?: number
  readonly cleanupPaused?: boolean
  readonly deleted?: true
}

export type MediaObject = ObjectCleanup & (
  | { readonly kind: 'staging', readonly safeAfterMs: number }
  | {
    readonly kind: 'sealed'
    readonly imageId: string
    readonly sourceETag: string
    readonly writeUntilMs: number
    readonly readUntilMs?: number
    readonly outcome: 'pending' | 'claimed' | 'abandoned'
  }
  | { readonly kind: 'derived', readonly evidence?: ImageBinding & { readonly imageId: string } }
  | { readonly kind: 'orphan' }
)

export interface MediaPost {
  readonly postId: string
  readonly ownerId: string
  readonly revision: number
  readonly state: 'pending' | 'published' | 'rejected' | 'reviewUnavailable' | 'takenDown' | 'deleted'
  readonly imageIds: readonly string[]
}

export interface MediaViewerSession {
  readonly userId: string
  readonly expiresAtMs: number
  readonly revokedAtMs: number | null
}

export interface MediaReport {
  readonly targetType: 'post' | 'reply'
  readonly targetId: string
}

export interface ImageGrant {
  readonly digest: string
  readonly expiresAtMs: number
  readonly postId: string
  readonly revision: number
  readonly imageIds: readonly string[]
  readonly variant: CommunityImageVariant
  readonly view: CommunityImageView
  readonly sessionId?: string
  readonly userId?: string
  readonly reportId?: string
}

export function sameBinding(binding: ImageBinding, postId: string, revision: number): boolean {
  return binding.postId === postId && binding.revision === revision
}
