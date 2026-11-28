import type { CloudMutationV1, CloudRequestV1, CloudResponseV1 } from './index.ts'

export type CommunityImageMime = 'image/jpeg' | 'image/png' | 'image/webp'
export type CommunityImageVariant = 'thumb' | 'full'
export type CommunityImageView = 'public' | 'mine' | 'report'

export interface ImageReservation {
  readonly localImageId: string
  readonly sizeBytes: number
  readonly mime: CommunityImageMime
}

export interface ReserveImagesInput {
  readonly draftId: string
  readonly images: readonly ImageReservation[]
}

export interface CompleteImageInput {
  readonly draftId: string
  readonly imageId: string
}

export interface CancelImagesInput {
  readonly draftId: string
  readonly imageIds: readonly string[]
}

export type ImageGrantInput = {
  readonly postId: string
  readonly imageIds: readonly string[]
  readonly variant: CommunityImageVariant
} & (
  | { readonly view: 'public' | 'mine', readonly reportId?: never }
  | { readonly view: 'report', readonly reportId: string }
)

export type ImageUploadSlot = {
  readonly localImageId: string
  readonly imageId: string
  readonly expiresAtMs: number
} & (
  | { readonly uploaded: true }
  | { readonly uploaded: false, readonly uploadUrl: string, readonly formFields: Readonly<Record<string, string>> }
)

export interface ReadyImageData {
  readonly imageId: string
  readonly state: 'ready'
  readonly expiresAtMs: number
}

export interface ImageGrantData {
  readonly token: string
  readonly expiresAtMs: number
  readonly images: readonly { readonly imageId: string, readonly url: string }[]
}

export interface CommunityMediaInputByOperation {
  'community.reserveImages': ReserveImagesInput
  'community.completeImage': CompleteImageInput
  'community.cancelImages': CancelImagesInput
  'community.imageGrant': ImageGrantInput
}

export interface CommunityMediaDataByOperation {
  'community.reserveImages': { readonly slots: readonly ImageUploadSlot[] }
  'community.completeImage': ReadyImageData
  'community.cancelImages': { readonly cancelledImageIds: readonly string[] }
  'community.imageGrant': ImageGrantData
}

export type CommunityMediaOperation = keyof CommunityMediaInputByOperation
export type CommunityMediaRequestV1<Operation extends CommunityMediaOperation = CommunityMediaOperation> = {
  [Op in Operation]: CloudRequestV1<Op, CommunityMediaInputByOperation[Op]>
    & (Op extends 'community.imageGrant' ? { mutation?: never } : { sessionToken: string, mutation: CloudMutationV1 })
}[Operation]
export type CommunityMediaResponseV1<Operation extends CommunityMediaOperation = CommunityMediaOperation> = CloudResponseV1<CommunityMediaDataByOperation[Operation]>
