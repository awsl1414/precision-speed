/**
 * 配图上传失败的「原因分类」：只回答一件事——**用户能不能自己解决**。
 *
 * 平台层的 `MediaUploadErrorReason` 有十种，分成十句文案没有意义：其中四种对用户是同一个
 * 动作（重试）。真正要分开的是「能不能行动」，以及**不可行动时不要让用户以为能修好**。
 * 对同一张图重试必然同样失败的（格式/大小被拒）归到「换一张」；我们自己的缺陷
 * （回包解析不认、状态码不符）归到「已记录、请反馈」，不写「可重试」，
 * 否则等于把 bug 伪装成用户的临时问题。
 */
// 分类的定义在业务层（页面要按它决定是否提供重试入口），这里只做映射。
import type { MediaUploadCause } from '../../features/community-media/contracts.ts'

export type MediaUploadErrorReason
  = | 'not-configured'
    | 'invalid-request'
    | 'invalid-response'
    | 'upload-unconfirmed'
    | 'transport'
    | 'unexpected-status'
    | 'aborted'
    | 'conflict'
    | 'expired'
    | 'auth-required'

export type { MediaUploadCause }

/**
 * 把平台原因映射成用户可行动的分类。
 *
 * 返回 `undefined` 表示这一条不需要给用户看（用户主动取消）。
 */
export function causeOf(reason: MediaUploadErrorReason): MediaUploadCause | undefined {
  switch (reason) {
    case 'auth-required':
      return 'not-signed-in'
    case 'transport':
    case 'conflict':
    case 'expired':
    case 'upload-unconfirmed':
      return 'retryable'
    case 'invalid-request':
      return 'rejected'
    case 'not-configured':
      return 'unavailable'
    case 'invalid-response':
    case 'unexpected-status':
      return 'fault'
    case 'aborted':
      // 用户自己点的取消：不是失败，不该出现在失败提示里。
      return undefined
  }
}

/** 该分类是否值得给出「重试」这个动作。`unavailable` 与 `fault` 明确不可以。 */
export function causeSuggestsRetry(cause: MediaUploadCause): boolean {
  return cause === 'retryable'
}
