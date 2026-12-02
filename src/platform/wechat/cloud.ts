import type { CloudErrorCode, CloudFailureV1, CloudIssueV1, CloudRequestV1, CloudResponseV1, IdentityDataByOperation, IdentityOperation, IdentityRequestV1, IdentitySessionData } from '../../../shared/cloud/index.ts'
import type { WechatBusinessEnvelope } from '../../../shared/cloud/wechat.ts'
import type { IdentityCredential, IdentityPort } from '../../features/identity/contracts.ts'
import { wechatBusinessRequestField } from '../../../shared/cloud/wechat.ts'

export interface WechatCloudConfig {
  enabled?: boolean
  env?: string
}

export interface WechatCloudHost {
  cloud?: {
    init: (config: { env: string }) => void
    callFunction: (options: { name: string, config: { env: string }, data: WechatBusinessEnvelope }) => Promise<unknown>
  }
  getStorageSync?: (key: string) => unknown
  setStorageSync?: (key: string, value: IdentityCredential) => void
  removeStorageSync?: (key: string) => void
}

export class WechatCloudError extends Error {
  readonly code = 'UNAVAILABLE'
  readonly retryable = true
  readonly reason: 'not-configured' | 'transport' | 'invalid-response'

  constructor(reason: WechatCloudError['reason']) {
    super('微信云服务暂不可用')
    this.name = 'WechatCloudError'
    this.reason = reason
  }
}

type RecordValue = Record<string, unknown>
type DataValidator<Data> = (value: unknown) => value is Data

const cloudErrorCodes = {
  BAD_REQUEST: true,
  UNSUPPORTED_VERSION: true,
  AUTH_REQUIRED: true,
  FORBIDDEN: true,
  NOT_FOUND: true,
  CONFLICT: true,
  REQUEST_EXPIRED: true,
  CURSOR_INVALID: true,
  INVALID_SCORE: true,
  SCORE_EXPIRED: true,
  MEDIA_INVALID: true,
  UPLOAD_EXPIRED: true,
  CONTENT_REJECTED: true,
  REVIEW_UNAVAILABLE: true,
  RATE_LIMITED: true,
  NOT_IMPLEMENTED: true,
  UNAVAILABLE: true,
} satisfies Record<CloudErrorCode, true>
const recognizedErrorCodes = Object.keys(cloudErrorCodes)

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasFields(value: RecordValue, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value)
  return required.every(key => keys.includes(key))
    && keys.every(key => required.includes(key) || optional.includes(key))
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isIssue(value: unknown): value is CloudIssueV1 {
  return isRecord(value)
    && hasFields(value, ['field', 'reason'], ['index'])
    && isNonEmptyString(value.field)
    && isNonEmptyString(value.reason)
    && (!Object.keys(value).includes('index') || isNonNegativeInteger(value.index))
}

function isCloudFailure(value: unknown): value is CloudFailureV1['error'] {
  return isRecord(value)
    && hasFields(value, ['code', 'retryable'], ['issues'])
    && typeof value.code === 'string'
    && recognizedErrorCodes.includes(value.code)
    && typeof value.retryable === 'boolean'
    && (!Object.keys(value).includes('issues') || (Array.isArray(value.issues) && value.issues.every(isIssue)))
}

function hasSessionFields(value: RecordValue): value is RecordValue & IdentitySessionData {
  return isNonNegativeInteger(value.expiresAtMs)
    && isNonEmptyString(value.nickname)
    && typeof value.canModerate === 'boolean'
}

const identityDataValidators: { [Op in IdentityOperation]: DataValidator<IdentityDataByOperation[Op]> } = {
  'identity.open': (value): value is IdentityDataByOperation['identity.open'] =>
    isRecord(value)
    && hasFields(value, ['sessionToken', 'expiresAtMs', 'nickname', 'canModerate'])
    && hasSessionFields(value)
    && isNonEmptyString(value.sessionToken),
  'identity.session': (value): value is IdentityDataByOperation['identity.session'] =>
    isRecord(value)
    && hasFields(value, ['expiresAtMs', 'nickname', 'canModerate'])
    && hasSessionFields(value),
  'identity.close': (value): value is IdentityDataByOperation['identity.close'] =>
    isRecord(value) && hasFields(value, ['closed']) && value.closed === true,
}

function parseResult<Data>(response: unknown, validateData: DataValidator<Data>): CloudResponseV1<Data> {
  const result = isRecord(response) && Object.keys(response).includes('result') ? response.result : undefined
  if (isRecord(result) && isNonEmptyString(result.requestId) && isNonNegativeInteger(result.serverTimeMs)) {
    const { ok, requestId, serverTimeMs } = result
    if (ok === true && hasFields(result, ['ok', 'requestId', 'serverTimeMs', 'data']) && validateData(result.data)) {
      return { ok, requestId, serverTimeMs, data: result.data }
    }
    if (ok === false && hasFields(result, ['ok', 'requestId', 'serverTimeMs', 'error']) && isCloudFailure(result.error)) {
      return { ok, requestId, serverTimeMs, error: result.error }
    }
  }
  throw new WechatCloudError('invalid-response')
}

export function createWechatCloud(
  config: WechatCloudConfig = {},
  host: WechatCloudHost | undefined = typeof wx === 'undefined' ? undefined : wx,
) {
  const env = config.enabled === true ? config.env?.trim() : undefined
  const cacheKey = env ? `precision-speed:identity:v1:${env}` : undefined
  let initialized = false
  let credential: IdentityCredential | null | undefined

  async function call<Data>(request: CloudRequestV1, validateData: DataValidator<Data>): Promise<CloudResponseV1<Data>> {
    const cloud = host?.cloud
    if (!env || !cloud) {
      throw new WechatCloudError('not-configured')
    }

    let response: unknown
    try {
      if (!initialized) {
        cloud.init({ env })
        initialized = true
      }
      response = await cloud.callFunction({
        name: 'precision_business',
        config: { env },
        data: { [wechatBusinessRequestField]: request },
      })
    }
    catch {
      throw new WechatCloudError('transport')
    }
    return parseResult(response, validateData)
  }

  function request<Op extends IdentityOperation>(request: IdentityRequestV1<Op> & { op: Op }) {
    return call(request, identityDataValidators[request.op])
  }

  function readCredential(): IdentityCredential | null {
    if (!cacheKey || credential !== undefined) {
      return credential ?? null
    }
    credential = null
    try {
      const stored = host?.getStorageSync?.(cacheKey)
      if (isRecord(stored)
        && hasFields(stored, ['sessionToken', 'expiresAtMs'])
        && isNonEmptyString(stored.sessionToken)
        && isNonNegativeInteger(stored.expiresAtMs)) {
        credential = { sessionToken: stored.sessionToken, expiresAtMs: stored.expiresAtMs }
      }
    }
    catch {
      return null
    }
    return credential
  }

  function writeCredential(value: IdentityCredential | null): void {
    if (!cacheKey) {
      return
    }
    credential = value
    try {
      if (value) {
        host?.setStorageSync?.(cacheKey, value)
      }
      else {
        host?.removeStorageSync?.(cacheKey)
      }
    }
    catch {
      // 本机存储不可写时，本次运行仍使用内存会话，下次启动由服务端重新校验缓存。
    }
  }

  return { call, request, readCredential, writeCredential } satisfies IdentityPort & { call: typeof call }
}
