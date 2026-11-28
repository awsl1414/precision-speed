import type { CommunityDependencies } from '../../../modules/community/index.ts'
import type { WechatReviewOptions } from './wechat-review-client.ts'
import { createWechatReviewClient, hasWechatValue, wechatResponseObject } from './wechat-review-client.ts'

type ReviewInput = Parameters<CommunityDependencies['reviewText']>[1]
type ReviewDecision = Awaited<ReturnType<CommunityDependencies['reviewText']>>

export type WechatTextReviewOptions = WechatReviewOptions

export function createWechatTextReviewer(options: WechatTextReviewOptions) {
  const { appSecret } = options
  const requestReview = createWechatReviewClient(options)

  return async function reviewText(openId: string | null, input: ReviewInput): Promise<ReviewDecision> {
    if (!hasWechatValue(appSecret) || !hasWechatValue(openId)) {
      return 'unavailable'
    }
    try {
      const result = await requestReview('/wxa/msg_sec_check', {
        version: 2,
        scene: input.kind === 'replyBody' ? 2 : 3,
        openid: openId,
        content: input.text,
      })
      if (result?.errcode === 87014) {
        return 'rejected'
      }
      if (result?.errcode === 0) {
        const suggest = wechatResponseObject(result.result)?.suggest
        if (suggest === 'pass') {
          return 'pass'
        }
        if (suggest === 'review' || suggest === 'risky') {
          return 'rejected'
        }
      }
      return 'unavailable'
    }
    catch {
      return 'unavailable'
    }
  }
}
