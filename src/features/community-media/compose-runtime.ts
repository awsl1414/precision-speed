import type { createWechatCloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import type { WechatCommunityMediaUploadHost } from '../../platform/wechat/community-media.ts'
import type { CommunityBoundDraftImage, CommunityMediaSource } from './contracts.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { isCommunityCosUploadOrigin, isCommunityHttpsOrigin } from '../../platform/wechat/community-media-origin.ts'
import { createWechatCommunityMediaSource, createWechatCommunityMediaStorage } from '../../platform/wechat/community-media.ts'
import { newCommunityId } from '../community/write.ts'
import { createCommunityMediaDraft } from './index.ts'

interface ComposeImageSupport {
  readonly cloudEnv?: string
  readonly imageOrigin?: string
  readonly uploadOrigin?: string
  readonly source?: CommunityMediaSource
  readonly uploadHost?: WechatCommunityMediaUploadHost
  readonly now?: () => number
}

export function createComposeImageFactory(
  { call, identity }: ReturnType<typeof createWechatCloudRuntime>,
  support: ComposeImageSupport = {},
) {
  const { cloudEnv, imageOrigin, uploadOrigin } = support
  if (!cloudEnv?.trim() || !isCommunityHttpsOrigin(imageOrigin) || !isCommunityCosUploadOrigin(uploadOrigin)) {
    return
  }
  const { source = createWechatCommunityMediaSource(), uploadHost, now = Date.now } = support
  const storage = createWechatCommunityMediaStorage({
    uploadOrigin,
    now,
    createMutation: () => ({ requestId: newCommunityId(), startedAtMs: now() }),
    request: payload => ({
      promise: call(payload, (value): value is unknown => typeof value === 'object' && value !== null),
      // 云函数调用只返回 Promise，媒体适配器负责隔离中止后的回执。
      abort() {},
    }),
  }, uploadHost)
  return (draftId: string, boundImages?: readonly CommunityBoundDraftImage[]) => createCommunityMediaDraft({
    draftId,
    boundImages,
    createLocalImageId: newCommunityId,
    now,
    currentCredential: identity.currentCredential,
    media: source,
    storage,
  })
}

export const createComposeImages = import.meta.env?.PLATFORM === 'weapp'
  ? createComposeImageFactory(cloudRuntime, {
      cloudEnv: import.meta.env.VITE_PRECISION_CLOUD_ENV,
      imageOrigin: import.meta.env.VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN,
      uploadOrigin: import.meta.env.VITE_PRECISION_COMMUNITY_UPLOAD_ORIGIN,
    })
  : undefined
