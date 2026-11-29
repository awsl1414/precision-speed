import type { CloudIssueV1, CloudMutationV1, CloudRequestV1 } from '../../../../shared/cloud/index.ts'
import { wechatBusinessRequestField } from '../../../../shared/cloud/wechat.ts'

export type WireRequest = CloudRequestV1<string, Record<string, unknown>>
type ParsedRequest
  = | { ok: true, request: WireRequest }
    | { ok: false, code: 'BAD_REQUEST' | 'UNSUPPORTED_VERSION', issue: CloudIssueV1 }

const businessKeys = new Set(['v', 'op', 'input', 'sessionToken', 'mutation'])
const legacyRequestKeys = new Set([
  ...businessKeys,
  'APPID',
  'OPENID',
  'ENV',
  'SOURCE',
  'UNIONID',
  'appId',
  'openId',
  'env',
  'source',
  'unionId',
  'userInfo',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function badField(field: string, reason: string): ParsedRequest {
  return { ok: false, code: 'BAD_REQUEST', issue: { field, reason } }
}

function isMutation(value: unknown): value is CloudMutationV1 {
  return isRecord(value)
    && Reflect.ownKeys(value).length === 2
    && Object.hasOwn(value, 'requestId')
    && Object.hasOwn(value, 'startedAtMs')
    && isNonEmptyString(value.requestId)
    && typeof value.startedAtMs === 'number'
    && Number.isSafeInteger(value.startedAtMs)
    && value.startedAtMs >= 0
}

export function parseRequest(event: unknown, wrapped = false): ParsedRequest {
  if (!isRecord(event)) {
    return badField('request', 'expected_object')
  }
  if (wrapped) {
    for (const key of businessKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(event, key)
      if (descriptor && !Object.hasOwn(descriptor, 'value')) {
        return badField(key, 'expected_data_property')
      }
    }
  }
  if (!Object.hasOwn(event, 'v') || !Number.isSafeInteger(event.v)) {
    return badField('v', 'expected_integer')
  }
  if (event.v !== 1) {
    return { ok: false, code: 'UNSUPPORTED_VERSION', issue: { field: 'v', reason: 'unsupported_version' } }
  }
  const allowedKeys = wrapped ? businessKeys : legacyRequestKeys
  if (Reflect.ownKeys(event).some(key => typeof key !== 'string' || !allowedKeys.has(key))) {
    return badField('request', 'unknown_field')
  }
  if (!Object.hasOwn(event, 'op') || !isNonEmptyString(event.op)) {
    return badField('op', 'expected_operation')
  }
  if (!Object.hasOwn(event, 'input') || !isRecord(event.input)) {
    return badField('input', 'expected_object')
  }

  const request: WireRequest = { v: 1, op: event.op, input: event.input }
  if (Object.hasOwn(event, 'sessionToken')) {
    if (typeof event.sessionToken !== 'string') {
      return badField('sessionToken', 'expected_string')
    }
    request.sessionToken = event.sessionToken
  }
  if (Object.hasOwn(event, 'mutation')) {
    if (!isMutation(event.mutation)) {
      return badField('mutation', 'invalid_mutation')
    }
    request.mutation = event.mutation
  }
  return { ok: true, request }
}

export function parseWechatRequest(event: unknown): ParsedRequest {
  if (!isRecord(event)) {
    return badField('request', 'expected_object')
  }
  const envelope = Object.getOwnPropertyDescriptor(event, wechatBusinessRequestField)
  if (!envelope) {
    return parseRequest(event)
  }
  if ([...businessKeys].some(key => Object.hasOwn(event, key))) {
    return badField('request', 'mixed_envelope')
  }
  if (!Object.hasOwn(envelope, 'value')) {
    return badField(wechatBusinessRequestField, 'expected_data_property')
  }
  return parseRequest(envelope.value, true)
}
