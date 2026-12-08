import type { ContractIssue } from './contract.ts'

/**
 * 页面消费的失败原因码。
 *
 * 这不是线上错误码：线上 `code` 是 `contract.ts` 里的小写闭集，各端口再把它与会话、传输和
 * 幂等结果归并成这里的原因码。页面只按原因码选文案与恢复动作，因此值保持稳定的上位概念
 * （`AUTH_REQUIRED` 同时覆盖 401 与换账号，`UNAVAILABLE` 同时覆盖传输失败与依赖故障）。
 *
 * 旧云信封的 `CloudErrorCode` 已删除：其中只服务于旧云 RPC 的取值（`UNSUPPORTED_VERSION`、
 * `INVALID_SCORE`、`SCORE_EXPIRED`、`MEDIA_INVALID`、`UPLOAD_EXPIRED`）不再有人产生，
 * 保留它们只会让页面继续分支到不存在的结果。
 */
export type HubFailureCode
  = | 'UNAVAILABLE'
    | 'AUTH_REQUIRED'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'BAD_REQUEST'
    | 'CURSOR_INVALID'
    | 'REQUEST_EXPIRED'
    | 'CONTENT_REJECTED'
    | 'REVIEW_UNAVAILABLE'
    | 'RATE_LIMITED'
    | 'NOT_IMPLEMENTED'

/** 端口交给页面的失败：原因码、可否重试，以及契约 1.4 的字段问题清单。 */
export interface HubFailure {
  readonly code: HubFailureCode
  readonly retryable: boolean
  readonly issues?: readonly ContractIssue[]
}
