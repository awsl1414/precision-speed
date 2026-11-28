import type { RankCompareData, RankListData, RankListItem, ScoreNetworkType, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { RankingPublicationStatus } from './contracts.ts'

export const RANKING_WINDOW_MS = 604_800_000
export const MAX_CHECK_RECORD_IDS = 100

const projectionFields = ['nodeId', 'methodId', 'finishedAtMs', 'downloadBps', 'uploadBps', 'latencyMs', 'networkType']
const networkTypes = new Set<unknown>(['wifi', '2g', '3g', '4g', '5g', 'unknown'] satisfies ScoreNetworkType[])

function hasFields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  const fields = Object.getOwnPropertyNames(value)
  return (prototype === Object.prototype || prototype === null)
    && required.every(key => fields.includes(key))
    && fields.every(key => required.includes(key) || optional.includes(key))
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isCanonicalRoundId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 22 && /^[\w-]{21}[AQgw]$/.test(value)
}

export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value)
}

export function isCursor(value: unknown): value is string {
  return isId(value) && value.length <= 1024
}

export function isInRankingWindow(finishedAtMs: number, asOfMs: number): boolean {
  return asOfMs - RANKING_WINDOW_MS < finishedAtMs && finishedAtMs <= asOfMs
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function hasValidProjection(value: Record<string, unknown>): boolean {
  const { nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType, deviceModel } = value
  return isId(nodeId) && isId(methodId)
    && isNonNegativeInteger(finishedAtMs) && finishedAtMs > 0
    && Number.isSafeInteger(finishedAtMs + RANKING_WINDOW_MS)
    && isPositiveFinite(downloadBps) && isPositiveFinite(uploadBps)
    && typeof latencyMs === 'number' && latencyMs >= 0 && latencyMs <= 30_000
    && networkTypes.has(networkType)
    && (!Object.getOwnPropertyDescriptor(value, 'deviceModel') || isId(deviceModel))
}

export function isScoreReport(value: unknown): value is ScoreReportV1 {
  return hasFields(value, ['v', 'roundId', ...projectionFields], ['deviceModel'])
    && value.v === 1 && isCanonicalRoundId(value.roundId) && !value.roundId.startsWith('local-') && hasValidProjection(value)
}

function isListItem(value: unknown, asOfMs: number): value is RankListItem {
  return hasFields(value, ['recordId', 'nodeLabel', 'source', 'expiresAtMs', ...projectionFields], ['deviceModel', 'mine', 'mineRevision'])
    && hasValidProjection(value)
    && isRecordId(value.recordId) && isId(value.nodeLabel) && value.source === 'userShared'
    && typeof value.finishedAtMs === 'number' && isInRankingWindow(value.finishedAtMs, asOfMs)
    && value.expiresAtMs === value.finishedAtMs + RANKING_WINDOW_MS
    && (!Object.getOwnPropertyDescriptor(value, 'mine') || value.mine === true)
    && (!Object.getOwnPropertyDescriptor(value, 'mineRevision')
      || (value.mine === true && isNonNegativeInteger(value.mineRevision) && value.mineRevision > 0))
}

export function isRankListData(value: unknown): value is RankListData {
  if (!hasFields(value, ['items', 'nextCursor', 'asOfMs', 'unavailableRecordIds'])) {
    return false
  }
  const { items, nextCursor, asOfMs, unavailableRecordIds } = value
  return isNonNegativeInteger(asOfMs)
    && (nextCursor === null || isCursor(nextCursor))
    && Array.isArray(items) && items.length <= 50 && Array.from(items).every(item => isListItem(item, asOfMs))
    && Array.isArray(unavailableRecordIds) && unavailableRecordIds.length <= MAX_CHECK_RECORD_IDS
    && Array.from(unavailableRecordIds).every(isRecordId)
}

function isPercentile(value: unknown, below: number, count: number): boolean {
  if (count < 20) {
    return value === null
  }
  if (!isNonNegativeInteger(value) || value > 100) {
    return false
  }
  const atLeast = (percent: number) => Math.floor(count / 100) * percent + Math.ceil((count % 100) * percent / 100)
  return below >= atLeast(value) && (value === 100 || below < atLeast(value + 1))
}

export function isRankCompareData(value: unknown): value is RankCompareData {
  if (!hasFields(value, [
    'nodeId',
    'methodId',
    'asOfMs',
    'sampleRevision',
    'sampleCount',
    'downloadBelowCount',
    'uploadBelowCount',
    'downloadPercentile',
    'uploadPercentile',
  ])) {
    return false
  }
  const { sampleCount, downloadBelowCount, uploadBelowCount, sampleRevision } = value
  return isId(value.nodeId) && isId(value.methodId) && isNonNegativeInteger(value.asOfMs)
    && isNonNegativeInteger(sampleRevision) && Number.isSafeInteger(sampleRevision + 1)
    && isNonNegativeInteger(sampleCount)
    && isNonNegativeInteger(downloadBelowCount) && downloadBelowCount <= sampleCount
    && isNonNegativeInteger(uploadBelowCount) && uploadBelowCount <= sampleCount
    && isPercentile(value.downloadPercentile, downloadBelowCount, sampleCount)
    && isPercentile(value.uploadPercentile, uploadBelowCount, sampleCount)
}

export function isRankStatusData(value: unknown): value is RankingPublicationStatus {
  if (hasFields(value, ['state', 'revision']) && value.state === 'unpublished') {
    return value.revision === 0
  }
  if (!hasFields(value, ['state', 'revision', 'recordId', 'expiresAtMs'])) {
    return false
  }
  return (value.state === 'published' || value.state === 'withdrawn' || value.state === 'ended')
    && isRecordId(value.recordId)
    && isNonNegativeInteger(value.revision) && value.revision > 0
    && isNonNegativeInteger(value.expiresAtMs) && value.expiresAtMs > RANKING_WINDOW_MS
}
