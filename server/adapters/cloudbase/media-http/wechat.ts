import type { MediaReviewObservation } from './inbox.ts'
import { Buffer } from 'node:buffer'
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto'
import { TextDecoder } from 'node:util'

export interface WechatCallbackConfig {
  appId: string
  token: string
  encodingAESKey: string
}

export class InvalidWechatCallback extends Error {
  readonly status: 400 | 401

  constructor(status: 400 | 401) {
    super('微信回调校验失败')
    this.status = status
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true })
const paddingBlockSize = 32
const messageOffset = 20

function parseObject(bytes: Buffer): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(bytes))
  }
  catch {
    throw new InvalidWechatCallback(400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidWechatCallback(400)
  }
  return parsed as Record<string, unknown>
}

function singleQueryValue(query: URLSearchParams, name: string): string {
  const values = query.getAll(name)
  if (values.length !== 1 || !values[0]) {
    throw new InvalidWechatCallback(400)
  }
  return values[0]
}

function verifySignature(query: URLSearchParams, name: string, parts: string[]): void {
  const timestamp = singleQueryValue(query, 'timestamp')
  const nonce = singleQueryValue(query, 'nonce')
  const signature = singleQueryValue(query, name)
  if (timestamp.length > 16 || /\D/.test(timestamp) || nonce.length > 32 || /\D/.test(nonce)
    || signature.length !== 40 || /[^a-f0-9]/i.test(signature)) {
    throw new InvalidWechatCallback(400)
  }

  const expected = createHash('sha1').update([timestamp, nonce, ...parts].sort().join('')).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw new InvalidWechatCallback(401)
  }
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !/[^\w.-]/.test(value)
}

function encryptedMessage(query: URLSearchParams, envelope: Record<string, unknown>): string {
  const modes = query.getAll('encrypt_type')
  const ciphertext = envelope.Encrypt
  if (modes.length > 1 || (modes.length === 1 && modes[0] !== 'aes')
    || typeof ciphertext !== 'string' || !ciphertext
    || Object.keys(envelope).some(key => key !== 'Encrypt' && key !== 'ToUserName')
    || (envelope.ToUserName !== undefined && !isIdentifier(envelope.ToUserName, 128))) {
    throw new InvalidWechatCallback(400)
  }
  return ciphertext
}

function decrypt(ciphertext: string, key: Buffer, appId: Buffer): Record<string, unknown> {
  const encrypted = Buffer.from(ciphertext, 'base64')
  if (encrypted.length === 0 || encrypted.length % paddingBlockSize !== 0 || encrypted.toString('base64') !== ciphertext) {
    throw new InvalidWechatCallback(400)
  }

  // 微信按 32 字节填充，不能使用 Node 按 AES 的 16 字节块自动去填充。
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const frame = Buffer.concat([decipher.update(encrypted), decipher.final()])
  const padding = frame.at(-1) ?? 0
  const length = frame.length - padding
  if (padding < 1 || padding > paddingBlockSize || length <= messageOffset + appId.length
    || frame.subarray(length).some(byte => byte !== padding)) {
    throw new InvalidWechatCallback(400)
  }

  const messageEnd = messageOffset + frame.readUInt32BE(16)
  if (messageEnd <= messageOffset || messageEnd + appId.length !== length) {
    throw new InvalidWechatCallback(400)
  }
  if (!timingSafeEqual(frame.subarray(messageEnd, length), appId)) {
    throw new InvalidWechatCallback(401)
  }
  return parseObject(frame.subarray(messageOffset, messageEnd))
}

function isInt32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31
}

function mediaReview(message: Record<string, unknown>, appId: string): MediaReviewObservation | null {
  const { MsgType, Event, appid, trace_id: traceId, version, errcode: errorCode } = message
  if (!isIdentifier(MsgType, 64) || (MsgType === 'event' ? !isIdentifier(Event, 128) : Event !== undefined)) {
    throw new InvalidWechatCallback(400)
  }
  if (Event !== 'wxa_media_check') {
    return null
  }
  if (!isIdentifier(appid, 18) || !isIdentifier(traceId, 128) || !isInt32(version) || version < 1 || !isInt32(errorCode)) {
    throw new InvalidWechatCallback(400)
  }
  if (appid !== appId) {
    throw new InvalidWechatCallback(401)
  }

  let suggest: MediaReviewObservation['result']['suggest'] = null
  if (version === 2 && errorCode === 0) {
    const result = message.result
    if (!result || typeof result !== 'object' || Array.isArray(result) || !('suggest' in result) || !isIdentifier(result.suggest, 32)) {
      throw new InvalidWechatCallback(400)
    }
    if (result.suggest === 'pass' || result.suggest === 'review' || result.suggest === 'risky') {
      suggest = result.suggest
    }
  }
  return { appId, traceId, result: { version, errorCode, suggest } }
}

export function createWechatCallbackProtocol({ appId, token, encodingAESKey }: WechatCallbackConfig) {
  if (typeof appId !== 'string' || appId.length !== 18 || !/^wx[a-f0-9]{16}$/.test(appId)
    || typeof token !== 'string' || !token.length || token.length > 128 || /[^a-z0-9]/i.test(token)
    || typeof encodingAESKey !== 'string' || encodingAESKey.length !== 43 || /[^A-Z0-9+/]/i.test(encodingAESKey)) {
    throw new Error('微信回调配置无效')
  }
  const aesKey = Buffer.from(`${encodingAESKey}=`, 'base64')
  if (aesKey.length !== 32 || aesKey.toString('base64') !== `${encodingAESKey}=`) {
    throw new Error('微信回调配置无效')
  }
  const receiver = Buffer.from(appId)

  return {
    verifyChallenge(query: URLSearchParams): string {
      verifySignature(query, 'signature', [token])
      const echo = singleQueryValue(query, 'echostr')
      if (Buffer.byteLength(echo) > 512) {
        throw new InvalidWechatCallback(400)
      }
      return echo
    },
    readMessage(query: URLSearchParams, body: Buffer): MediaReviewObservation | null {
      const ciphertext = encryptedMessage(query, parseObject(body))
      verifySignature(query, 'msg_signature', [token, ciphertext])
      return mediaReview(decrypt(ciphertext, aesKey, receiver), appId)
    },
  }
}
