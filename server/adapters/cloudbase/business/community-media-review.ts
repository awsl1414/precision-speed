import type { CosReviewReader } from '../media-cos/index.ts'
import type { WechatReviewOptions } from './wechat-review-client.ts'
import { isMediaObjectKey } from '../../../modules/community-media/model.ts'
import { createWechatReviewClient, hasWechatValue } from './wechat-review-client.ts'

export interface WechatImageReviewOptions extends WechatReviewOptions {
  readonly reviewReader: CosReviewReader
}

export interface WechatImageReviewInput {
  readonly authorOpenId: string
  readonly fullKey: string
  readonly stopAtMs?: number
}

export type WechatImageReviewSubmission = { readonly status: 'submitted', readonly traceId: string } | { readonly status: 'unavailable' }

function isSignedReviewUrl(value: unknown, fullKey: string): value is string {
  if (!hasWechatValue(value)) {
    return false
  }
  const url = URL.parse(value)
  return !!url && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash
    && /^[a-z\d-]+\.cos\.[a-z\d-]+\.myqcloud\.com$/.test(url.hostname)
    && url.pathname === `/${fullKey}`
    && !!url.searchParams.get('q-signature') && !!url.searchParams.get('x-cos-security-token')
}

export function createWechatImageReviewer(options: WechatImageReviewOptions) {
  const { appId, appSecret, reviewReader, now = Date.now } = options
  const requestReview = createWechatReviewClient(options)

  return async function submitImageReview(input: WechatImageReviewInput): Promise<WechatImageReviewSubmission> {
    try {
      const { authorOpenId, fullKey, stopAtMs } = input
      if (!hasWechatValue(appId) || !hasWechatValue(appSecret)
        || (stopAtMs !== undefined && (!Number.isSafeInteger(stopAtMs) || stopAtMs <= now()))
        || typeof authorOpenId !== 'string' || !authorOpenId || authorOpenId.length > 128 || /[^\w-]/.test(authorOpenId)
        || typeof fullKey !== 'string' || !isMediaObjectKey(fullKey) || !fullKey.endsWith('/full')) {
        return { status: 'unavailable' }
      }

      const mediaUrl = await reviewReader.signReviewGet(fullKey, stopAtMs)
      if (!isSignedReviewUrl(mediaUrl, fullKey)) {
        return { status: 'unavailable' }
      }

      const result = await requestReview('/wxa/media_check_async', {
        media_url: mediaUrl,
        media_type: 2,
        version: 2,
        scene: 3,
        openid: authorOpenId,
      }, stopAtMs)
      const traceId = result?.trace_id
      if (result?.errcode === 0 && typeof traceId === 'string' && traceId.length > 0
        && traceId.length <= 128 && !/[^\w.-]/.test(traceId)) {
        return { status: 'submitted', traceId }
      }
    }
    catch {
      return { status: 'unavailable' }
    }
    return { status: 'unavailable' }
  }
}
