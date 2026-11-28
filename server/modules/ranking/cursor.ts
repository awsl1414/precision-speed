import type { RankingScope } from './model.ts'
import type { RankSortTuple } from './ports.ts'
import { Buffer } from 'node:buffer'
import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto'
import { isInputObject, isNonNegativeInteger } from './model.ts'

const cursorLifetimeMs = 30 * 60 * 1000
const recordIdPattern = /^[a-f0-9]{64}$/
const cursorPattern = /^[\w-]+\.[\w-]{43}$/

export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && recordIdPattern.test(value)
}

export function compareRankTuples(a: RankSortTuple, b: RankSortTuple): number {
  return b.finishedAtMs - a.finishedAtMs || b.publishedAtMs - a.publishedAtMs
    || (a.recordId === b.recordId ? 0 : a.recordId > b.recordId ? -1 : 1)
}

export function createRankCursor(scope: RankingScope, signingKey: Uint8Array) {
  if (signingKey.byteLength < 32) {
    throw new Error('排行游标签名密钥至少需要 32 字节')
  }
  const key = createSecretKey(signingKey)
  const scopePrefix = JSON.stringify([scope.appId, scope.environmentId])

  function mac(domain: string, value: string) {
    return createHmac('sha256', key).update(JSON.stringify([domain, scopePrefix, value])).digest('base64url')
  }

  function viewerScope(ownerId: string | null) {
    return ownerId === null ? 'guest' : mac('precision.ranking.viewer.v1', ownerId)
  }

  return {
    encode(ownerId: string | null, firstPageAsOfMs: number, lastScannedSortTuple: RankSortTuple): string {
      const { finishedAtMs, publishedAtMs, recordId } = lastScannedSortTuple
      const payload = Buffer.from(JSON.stringify({
        version: 1,
        op: 'ranking.list',
        filters: {},
        viewerScope: viewerScope(ownerId),
        firstPageAsOfMs,
        lastScannedSortTuple: { finishedAtMs, publishedAtMs, recordId },
        expiresAtMs: firstPageAsOfMs + cursorLifetimeMs,
      })).toString('base64url')
      return `${payload}.${mac('precision.ranking.cursor.v1', payload)}`
    },

    decode(cursor: string, ownerId: string | null, asOfMs: number): { firstPageAsOfMs: number, after: RankSortTuple } | null {
      if (cursor.length > 1024 || !cursorPattern.test(cursor)) {
        return null
      }
      const dot = cursor.indexOf('.')
      const payload = cursor.slice(0, dot)
      const suppliedMac = cursor.slice(dot + 1)
      const expectedMac = mac('precision.ranking.cursor.v1', payload)
      if (suppliedMac.length !== expectedMac.length || !timingSafeEqual(Buffer.from(suppliedMac), Buffer.from(expectedMac))) {
        return null
      }
      let decoded: unknown
      try {
        decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      }
      catch {
        return null
      }
      if (!isInputObject(decoded)) {
        return null
      }
      const { version, op, filters, viewerScope: viewer, firstPageAsOfMs, lastScannedSortTuple, expiresAtMs } = decoded
      if (version !== 1 || op !== 'ranking.list' || !isInputObject(filters) || Reflect.ownKeys(filters).length > 0
        || viewer !== viewerScope(ownerId) || !isNonNegativeInteger(firstPageAsOfMs) || firstPageAsOfMs > asOfMs
        || expiresAtMs !== firstPageAsOfMs + cursorLifetimeMs || expiresAtMs <= asOfMs || !isInputObject(lastScannedSortTuple)) {
        return null
      }
      const { finishedAtMs, publishedAtMs, recordId } = lastScannedSortTuple
      if (!isNonNegativeInteger(finishedAtMs) || !isNonNegativeInteger(publishedAtMs)
        || finishedAtMs > publishedAtMs || publishedAtMs > firstPageAsOfMs || !isRecordId(recordId)) {
        return null
      }
      return { firstPageAsOfMs, after: { finishedAtMs, publishedAtMs, recordId } }
    },
  }
}
