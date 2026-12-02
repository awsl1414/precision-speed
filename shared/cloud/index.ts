export interface CloudMutationV1 {
  requestId: string
  startedAtMs: number
}

export interface CloudRequestV1<Operation extends string = string, Input extends object = object> {
  v: 1
  op: Operation
  input: Input
  sessionToken?: string
  mutation?: CloudMutationV1
}

export type CloudErrorCode
  = | 'BAD_REQUEST'
    | 'UNSUPPORTED_VERSION'
    | 'AUTH_REQUIRED'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'REQUEST_EXPIRED'
    | 'CURSOR_INVALID'
    | 'INVALID_SCORE'
    | 'SCORE_EXPIRED'
    | 'MEDIA_INVALID'
    | 'UPLOAD_EXPIRED'
    | 'CONTENT_REJECTED'
    | 'REVIEW_UNAVAILABLE'
    | 'RATE_LIMITED'
    | 'NOT_IMPLEMENTED'
    | 'UNAVAILABLE'

export interface CloudIssueV1 {
  field: string
  index?: number
  reason: string
}

interface CloudResponseMetaV1 {
  requestId: string
  serverTimeMs: number
}

export interface CloudSuccessV1<Data> extends CloudResponseMetaV1 {
  ok: true
  data: Data
}

export interface CloudFailureV1 extends CloudResponseMetaV1 {
  ok: false
  error: {
    code: CloudErrorCode
    retryable: boolean
    issues?: CloudIssueV1[]
  }
}

export type CloudResponseV1<Data> = CloudSuccessV1<Data> | CloudFailureV1

export interface CloudPageV1<Item> {
  items: Item[]
  nextCursor: string | null
  asOfMs: number
}

export interface IdentitySessionData {
  expiresAtMs: number
  nickname: string
  canModerate: boolean
}

export interface IdentityOpenData extends IdentitySessionData {
  sessionToken: string
}

export interface IdentityCloseData {
  closed: true
}

export interface IdentityDataByOperation {
  'identity.open': IdentityOpenData
  'identity.session': IdentitySessionData
  'identity.close': IdentityCloseData
}

export type IdentityOperation = keyof IdentityDataByOperation

export type IdentityRequestV1<Operation extends IdentityOperation = IdentityOperation> = {
  [Op in Operation]: CloudRequestV1<Op, Record<string, never>>
    & (Op extends 'identity.open' ? unknown : { sessionToken: string })
}[Operation]

export type IdentityResponseV1<Operation extends IdentityOperation = IdentityOperation> = CloudResponseV1<IdentityDataByOperation[Operation]>
