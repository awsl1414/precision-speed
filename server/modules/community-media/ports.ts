import type { CommunityImageMime } from '../../../shared/cloud/media.ts'
import type { DraftSlot, ImageGrant, MediaImage, MediaObject, MediaPost, MediaReport, MediaViewerSession, ObjectMetadata } from './model.ts'

export interface MediaTransaction {
  getImage: (imageId: string) => Promise<MediaImage | null>
  putImage: (image: MediaImage) => Promise<void>
  deleteImage: (imageId: string) => Promise<void>
  getDraftSlots: (ownerId: string, draftId: string) => Promise<readonly DraftSlot[]>
  putDraftSlots: (ownerId: string, draftId: string, slots: readonly DraftSlot[]) => Promise<void>
  getObject: (key: string) => Promise<MediaObject | null>
  putObject: (object: MediaObject) => Promise<void>
  deleteObject: (key: string) => Promise<void>
  getGrant: (digest: string) => Promise<ImageGrant | null>
  putGrant: (grant: ImageGrant) => Promise<void>
  deleteGrant: (digest: string) => Promise<void>
  getPost: (postId: string) => Promise<MediaPost | null>
  getSession: (sessionId: string) => Promise<MediaViewerSession | null>
  isMaintainer: (userId: string) => Promise<boolean>
  getReport: (reportId: string, nowMs: number) => Promise<MediaReport | null>
  hasEvidenceHold: (reference: { readonly postId: string, readonly imageId: string, readonly revision: number }, nowMs: number) => Promise<boolean>
}

export interface MediaCleanupCandidate {
  readonly kind: 'image' | 'object' | 'grant'
  readonly id: string
}

export interface MediaStoreBudget {
  readonly stopAtMs: number
  readonly signal?: AbortSignal
}

export interface MediaStore {
  transaction: <T>(work: (transaction: MediaTransaction) => Promise<T>, budget?: MediaStoreBudget) => Promise<T>
  scanCleanup: (query: { readonly nowMs: number, readonly limit: number }, budget?: MediaStoreBudget) => Promise<readonly MediaCleanupCandidate[]>
}

export interface UploadPolicyInput {
  readonly bucket: string
  readonly expiresAtMs: number
  readonly contentLengthRange: readonly [min: 1, max: 20_000_000]
  readonly fixedFields: {
    readonly 'key': string
    readonly 'Content-Type': CommunityImageMime
    readonly 'success_action_status': '204'
  }
}

export interface MediaStorage {
  signPost: (policy: UploadPolicyInput) => Promise<{
    readonly uploadUrl: string
    readonly formFields: Readonly<Record<string, string>>
  }>
  head: (key: string) => Promise<ObjectMetadata | null>
  copyIfMatch: (input: {
    readonly sourceKey: string
    readonly destinationKey: string
    readonly sourceETag: string
    readonly writeUntilMs: number
  }) => Promise<'copied' | 'source-changed'>
  deleteObject: (input: { readonly key: string, readonly leaseUntilMs: number }) => Promise<void>
}

export interface MediaOptions {
  readonly store: MediaStore
  readonly storage: MediaStorage
  readonly bucket: string
  readonly downloadBaseUrl: string
  readonly uploadSafetyMs: number
  readonly objectLeaseMs: number
  readonly now?: () => number
  readonly randomId?: () => string
}
