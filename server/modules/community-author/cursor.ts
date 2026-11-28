import type { AuthorSortTuple, CommunityAuthorDependencies } from './ports.ts'
import { Buffer } from 'node:buffer'
import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto'
import { CommunityError } from '../community/contracts.ts'

const lifetimeMs = 30 * 60 * 1000

interface AuthorCursor {
  version: 1
  op: 'community.mine'
  filters: Record<string, never>
  viewerScope: string
  firstPageAsOfMs: number
  lastScannedSortTuple: AuthorSortTuple
  expiresAtMs: number
}

function invalidCursor(): never {
  throw new CommunityError('CURSOR_INVALID')
}

export function createAuthorCursor({ scope, cursorSigningKey }: Pick<CommunityAuthorDependencies, 'scope' | 'cursorSigningKey'>) {
  if (cursorSigningKey.byteLength < 32) {
    throw new Error('作者游标签名密钥至少需要 32 字节')
  }
  const key = createSecretKey(cursorSigningKey)
  const { appId, environmentId } = scope
  function mac(purpose: string, value: string) {
    return createHmac('sha256', key).update(JSON.stringify([purpose, appId, environmentId, value])).digest('base64url')
  }

  return {
    encode(ownerId: string, firstPageAsOfMs: number, lastScannedSortTuple: AuthorSortTuple) {
      const cursor: AuthorCursor = {
        version: 1,
        op: 'community.mine',
        filters: {},
        viewerScope: mac('community.mine.viewer', ownerId),
        firstPageAsOfMs,
        lastScannedSortTuple,
        expiresAtMs: firstPageAsOfMs + lifetimeMs,
      }
      const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
      return `${payload}.${mac('community.mine.cursor', payload)}`
    },
    decode(token: unknown, ownerId: string, now: number) {
      if (typeof token !== 'string' || token.length > 2048 || !/^[\w-]+\.[\w-]{43}$/.test(token)) {
        invalidCursor()
      }
      const [payload, signature] = token.split('.')
      const expected = mac('community.mine.cursor', payload)
      if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
        invalidCursor()
      }

      let cursor: AuthorCursor
      try {
        cursor = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AuthorCursor
      }
      catch {
        invalidCursor()
      }
      if (cursor?.version !== 1 || cursor.op !== 'community.mine' || JSON.stringify(cursor.filters) !== '{}'
        || cursor.viewerScope !== mac('community.mine.viewer', ownerId)
        || !Number.isSafeInteger(cursor.firstPageAsOfMs) || cursor.firstPageAsOfMs < 0 || cursor.firstPageAsOfMs > now
        || cursor.expiresAtMs !== cursor.firstPageAsOfMs + lifetimeMs || cursor.expiresAtMs <= now
        || !Array.isArray(cursor.lastScannedSortTuple) || cursor.lastScannedSortTuple.length !== 2) {
        invalidCursor()
      }
      const [submittedAtMs, postId] = cursor.lastScannedSortTuple
      if (!Number.isSafeInteger(submittedAtMs) || submittedAtMs < 0 || submittedAtMs > cursor.firstPageAsOfMs
        || typeof postId !== 'string' || postId.length === 0) {
        invalidCursor()
      }
      return cursor
    },
  }
}
