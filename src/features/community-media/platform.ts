import type { CloudMutationV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { CommunityImageReservation, CommunityMediaRequest } from './contracts.ts'

export type CommunityMediaCloudRequest = { sessionToken: string, mutation: CloudMutationV1 } & (
  | CloudRequestV1<'community.reserveImages', { draftId: string, images: readonly CommunityImageReservation[] }>
  | CloudRequestV1<'community.completeImage', { draftId: string, imageId: string }>
  | CloudRequestV1<'community.cancelImages', { draftId: string, imageIds: readonly string[] }>
)

export type CommunityMediaCloudRoute = (request: CommunityMediaCloudRequest) => CommunityMediaRequest<unknown>

export interface CommunityMediaUploadProgress {
  readonly localImageId: string
  readonly imageId: string
  readonly percent: number
  readonly bytesSent: number
  readonly bytesExpected: number
}
