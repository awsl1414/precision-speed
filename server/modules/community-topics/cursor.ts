import type { CommunityActor, PublicationSortTuple } from '../community/contracts.ts'
import { Buffer } from 'node:buffer'
import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto'
import { CommunityError } from '../community/contracts.ts'

const cursorTtlMs = 30 * 60 * 1000
const tokenPattern = /^[\w-]+\.[\w-]{43}$/

interface TopicCursor {
  version: 1
  op: 'community.topicPosts'
  filters: { topicId: string }
  viewerScope: string
  firstPageAsOfMs: number
  lastScannedSortTuple: PublicationSortTuple
  expiresAtMs: number
}

function invalidCursor(): never {
  throw new CommunityError('CURSOR_INVALID')
}

export function createTopicCursor(signingKey: Uint8Array) {
  if (signingKey.byteLength < 32) {
    throw new Error('话题游标签名密钥至少需要 32 字节')
  }
  const key = createSecretKey(signingKey)

  function mac(purpose: string, value: string) {
    return createHmac('sha256', key).update(purpose).update('\0').update(value).digest('base64url')
  }

  function viewerScope(actor?: CommunityActor) {
    return actor ? mac('community.topic.viewer', actor.userId) : 'guest'
  }

  return {
    encode(topicId: string, actor: CommunityActor | undefined, firstPageAsOfMs: number, lastScannedSortTuple: PublicationSortTuple): string {
      const cursor: TopicCursor = {
        version: 1,
        op: 'community.topicPosts',
        filters: { topicId },
        viewerScope: viewerScope(actor),
        firstPageAsOfMs,
        lastScannedSortTuple,
        expiresAtMs: firstPageAsOfMs + cursorTtlMs,
      }
      const payload = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
      return `${payload}.${mac('community.topic.cursor', payload)}`
    },

    decode(token: unknown, topicId: string, actor: CommunityActor | undefined, now: number): TopicCursor {
      if (typeof token !== 'string' || token.length > 1024 || !tokenPattern.test(token)) {
        invalidCursor()
      }
      const [payload, signature] = token.split('.')
      const expected = mac('community.topic.cursor', payload)
      if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
        invalidCursor()
      }
      let cursor: TopicCursor
      try {
        cursor = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TopicCursor
      }
      catch {
        invalidCursor()
      }
      if (cursor?.version !== 1 || cursor.op !== 'community.topicPosts' || cursor.filters?.topicId !== topicId
        || cursor.viewerScope !== viewerScope(actor) || !Number.isSafeInteger(cursor.firstPageAsOfMs)
        || cursor.firstPageAsOfMs < 0 || cursor.firstPageAsOfMs > now
        || cursor.expiresAtMs !== cursor.firstPageAsOfMs + cursorTtlMs || cursor.expiresAtMs <= now
        || !Array.isArray(cursor.lastScannedSortTuple) || cursor.lastScannedSortTuple.length !== 2) {
        invalidCursor()
      }
      const [time, postId] = cursor.lastScannedSortTuple
      if (!Number.isSafeInteger(time) || time < 0 || time > cursor.firstPageAsOfMs || typeof postId !== 'string' || postId.length === 0) {
        invalidCursor()
      }
      return cursor
    },
  }
}
