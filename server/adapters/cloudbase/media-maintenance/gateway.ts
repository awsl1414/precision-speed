import type { ImageReviewGateway } from '../../../modules/community-media-review/index.ts'
import type { WechatReviewOptions } from '../business/wechat-review-client.ts'
import type { CosReviewReader } from '../media-cos/index.ts'
import { createWechatImageReviewer } from '../business/community-media-review.ts'

export function createMaintenanceGateway(options: WechatReviewOptions & { readonly reviewReader: CosReviewReader }): ImageReviewGateway {
  const submitImageReview = createWechatImageReviewer(options)
  return {
    async request({ appId, openId, full, stopAtMs }) {
      if (appId !== options.appId) {
        return { outcome: 'unavailable' }
      }
      const result = await submitImageReview({ authorOpenId: openId, fullKey: full.key, stopAtMs })
      return result.status === 'submitted'
        ? { outcome: 'accepted', traceId: result.traceId }
        : { outcome: 'unavailable' }
    },
  }
}
