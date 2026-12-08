import type { WechatCommunityMediaUploadHost } from '../../platform/wechat/community-media.ts'
import type { CommunityBoundDraftImage, CommunityMediaSource } from './contracts.ts'
import type { HubMediaTarget } from './hub-media-contract.ts'
import type { HubMediaSend } from './platform.ts'
import { createWechatCommunityMediaSource, createWechatCommunityMediaStorage } from '../../platform/wechat/community-media.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { newCommunityId } from '../community/write.ts'
import { isHubMediaTarget } from './hub-media-contract.ts'
import { createCommunityMediaDraft } from './index.ts'

export interface ComposeImageOptions {
  readonly target?: HubMediaTarget
  readonly send?: HubMediaSend
  /** 取当前会话的出站授权头；字节上传不走会话内核，必须显式交给宿主上传 API。 */
  readonly authorization?: () => Readonly<Record<string, string>> | undefined
  readonly createActionKey?: () => string | undefined
  readonly currentCredential?: () => import('../identity/contracts.ts').IdentityCredential | null
  readonly source?: CommunityMediaSource
  readonly uploadHost?: WechatCommunityMediaUploadHost
  readonly now?: () => number
}

/**
 * 配图草稿的唯一装配点：预留 → 写字节 → 完成都经 Hub，字节上传地址由预留回包签发。
 * 缺少可信目标或会话出口时返回 undefined，页面据此关闭配图，不回落到旧云或 COS 直传。
 */
export function createComposeImageFactory(options: ComposeImageOptions = {}) {
  const { target, send, authorization, createActionKey, currentCredential = () => null, now = Date.now } = options
  if (!isHubMediaTarget(target) || !send || !createActionKey) {
    return
  }
  const source = options.source ?? createWechatCommunityMediaSource()
  const storage = createWechatCommunityMediaStorage({ target, send, ...(authorization && { authorization }), createActionKey, now }, options.uploadHost)
  return (draftId: string, boundImages?: readonly CommunityBoundDraftImage[], expectedRevision?: number) =>
    createCommunityMediaDraft({
      draftId,
      boundImages,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      createLocalImageId: newCommunityId,
      now,
      currentCredential,
      media: source,
      storage,
    })
}

const media = hubCommunityRuntime?.media
const identity = hubCommunityRuntime?.identity

export const createComposeImages = import.meta.env?.PLATFORM === 'weapp' && media && identity
  ? createComposeImageFactory({
      target: media.target,
      send: media.send,
      authorization: media.authorization,
      createActionKey: media.createActionKey,
      currentCredential: identity.currentCredential,
    })
  : undefined
