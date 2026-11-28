import { createHash, randomBytes } from 'node:crypto'
import { MediaError, mediaLimits } from './model.ts'

export function secureId(): string {
  return randomBytes(32).toString('base64url')
}

export function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && !/[^\w-]/.test(value)
}

export function isImageIdList(value: unknown, minimum = 0): value is readonly string[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= mediaLimits.imageCount
    && Array.from(value).every(isId) && new Set(value).size === value.length
}

export function inputFields(input: unknown, allowed: readonly string[], field = 'input', index?: number): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new MediaError('BAD_REQUEST', [{ field, index, reason: 'invalid-object' }])
  }
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new MediaError('BAD_REQUEST', [{ field, index, reason: 'invalid-object' }])
  }
  if (Object.keys(input).some(key => !allowed.includes(key))) {
    throw new MediaError('BAD_REQUEST', [{ field, index, reason: 'unknown-field' }])
  }
  return input as Record<string, unknown>
}

export async function storageCall<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  }
  catch {
    throw new MediaError('UNAVAILABLE')
  }
}
