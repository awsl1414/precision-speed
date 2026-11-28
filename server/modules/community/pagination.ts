import type { CommunityActor, CommunityCategory, CommunityPage, PublicationCandidates, PublicationScan, PublicationSortTuple } from './contracts.ts'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { CommunityError } from './contracts.ts'
import { badField } from './input.ts'

const cursorTtlMs = 30 * 60 * 1000

type PageScope = { op: 'community.list', filters: { category?: CommunityCategory } }
  | { op: 'community.replies', filters: { postId: string } }

interface PageCursor {
  version: 1
  op: PageScope['op']
  filters: PageScope['filters']
  viewerScope: string
  firstPageAsOfMs: number
  lastScannedSortTuple: PublicationSortTuple
  expiresAtMs: number
}

function mac(key: Uint8Array, purpose: string, value: string): Buffer {
  return createHmac('sha256', key).update(purpose).update('\0').update(value).digest()
}

function invalidCursor(): never {
  throw new CommunityError('CURSOR_INVALID')
}

function decodeCursor(token: unknown, key: Uint8Array, scope: PageScope, viewerScope: string, now: number): PageCursor {
  if (typeof token !== 'string') {
    invalidCursor()
  }
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra !== undefined) {
    invalidCursor()
  }
  const actual = Buffer.from(signature, 'base64url')
  const expected = mac(key, 'community.cursor', payload)
  if (actual.length !== expected.length || actual.toString('base64url') !== signature || !timingSafeEqual(actual, expected)) {
    invalidCursor()
  }

  let cursor: PageCursor
  try {
    cursor = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as PageCursor
  }
  catch {
    invalidCursor()
  }
  if (cursor?.version !== 1 || cursor.op !== scope.op || cursor.viewerScope !== viewerScope
    || JSON.stringify(cursor.filters) !== JSON.stringify(scope.filters)
    || !Number.isSafeInteger(cursor.firstPageAsOfMs) || cursor.firstPageAsOfMs < 0 || cursor.firstPageAsOfMs > now
    || cursor.expiresAtMs !== cursor.firstPageAsOfMs + cursorTtlMs || cursor.expiresAtMs <= now
    || !Array.isArray(cursor.lastScannedSortTuple) || cursor.lastScannedSortTuple.length !== 2) {
    invalidCursor()
  }
  const [time, id] = cursor.lastScannedSortTuple
  if (!Number.isSafeInteger(time) || time < 0 || time > cursor.firstPageAsOfMs || typeof id !== 'string' || id.length === 0) {
    invalidCursor()
  }
  return cursor
}

export async function readPage<T>(
  key: Uint8Array,
  scope: PageScope,
  actor: CommunityActor | undefined,
  now: number,
  { limit = 20, cursor }: { limit?: unknown, cursor?: unknown },
  candidates: (window: PublicationScan) => Promise<PublicationCandidates>,
  readVisible: (tuple: PublicationSortTuple) => Promise<T | null>,
): Promise<CommunityPage<T>> {
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    badField('limit')
  }
  const viewerScope = actor ? mac(key, 'community.viewer', actor.userId).toString('base64url') : 'guest'
  const previous = cursor === undefined ? null : decodeCursor(cursor, key, scope, viewerScope, now)
  const asOfMs = previous?.firstPageAsOfMs ?? now
  const { tuples, hasMore } = await candidates({ asOfMs, after: previous?.lastScannedSortTuple ?? null, limit: 5 * limit })
  const items: T[] = []
  let scanned = 0
  while (scanned < tuples.length && items.length < limit) {
    const batch = await Promise.all(tuples.slice(scanned, scanned + limit).map(readVisible))
    for (const item of batch) {
      scanned += 1
      if (item !== null) {
        items.push(item)
      }
      if (items.length === limit) {
        break
      }
    }
  }

  let nextCursor = null
  if (scanned > 0 && (hasMore || scanned < tuples.length)) {
    const next: PageCursor = {
      version: 1,
      op: scope.op,
      filters: scope.filters,
      viewerScope,
      firstPageAsOfMs: asOfMs,
      lastScannedSortTuple: tuples[scanned - 1],
      expiresAtMs: asOfMs + cursorTtlMs,
    }
    const payload = Buffer.from(JSON.stringify(next), 'utf8').toString('base64url')
    nextCursor = `${payload}.${mac(key, 'community.cursor', payload).toString('base64url')}`
  }
  return { items, nextCursor, asOfMs }
}
