import type { MediaOptions } from './ports.ts'
import { createBindings } from './bindings.ts'
import { createCleanup } from './cleanup.ts'
import { createGrants } from './grants.ts'
import { isId, secureId } from './internal.ts'
import { MediaError } from './model.ts'
import { createUploads } from './uploads.ts'

export type { ImageReadAuthorization } from './grants.ts'
export { isId as isMediaId, isImageIdList as isMediaImageIdList } from './internal.ts'
export type { DraftSlot, ImageBinding, ImageGrant, MediaImage, MediaObject, MediaPost, MediaReport, MediaViewerSession, SanitizedImage, SealedImage } from './model.ts'
export { isMediaObjectKey, MediaError, mediaLimits } from './model.ts'
export type { MediaCleanupCandidate, MediaOptions, MediaStorage, MediaStore, MediaStoreBudget, MediaTransaction, UploadPolicyInput } from './ports.ts'

export function createCommunityMedia(options: MediaOptions) {
  const url = new URL(options.downloadBaseUrl)
  if (!options.bucket.trim() || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !Number.isSafeInteger(options.uploadSafetyMs) || options.uploadSafetyMs < 0
    || !Number.isSafeInteger(options.objectLeaseMs) || options.objectLeaseMs <= 0) {
    throw new TypeError('社区图片接入配置无效')
  }
  const random = options.randomId ?? secureId
  const dependencies = {
    ...options,
    downloadBaseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    now: options.now ?? Date.now,
    randomId() {
      const id = random()
      if (!isId(id)) {
        throw new MediaError('UNAVAILABLE')
      }
      return id
    },
  }
  return {
    ...createUploads(dependencies),
    ...createBindings(dependencies),
    ...createGrants(dependencies),
    ...createCleanup(dependencies),
  }
}
