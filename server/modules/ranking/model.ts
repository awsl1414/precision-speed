import type { CloudErrorCode, CloudIssueV1, CloudPageV1 } from '../../../shared/cloud/index.ts'

export const rankingWindowMs = 604_800_000
export const openSampleRevision = Number.MAX_SAFE_INTEGER

export interface RankingScope {
  readonly appId: string
  readonly environmentId: string
}

export const scoreNetworkTypes = ['wifi', '2g', '3g', '4g', '5g', 'unknown'] as const
export type ScoreNetworkType = (typeof scoreNetworkTypes)[number]

export interface ScoreReportV1 extends ScoreProjection {
  readonly v: 1
  readonly roundId: string
}

export interface ScorePair {
  readonly nodeId: string
  readonly methodId: string
}

export interface ScoreProjection extends ScorePair {
  readonly finishedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
  readonly networkType: ScoreNetworkType
  readonly deviceModel?: string
}

export interface RankListItem extends ScoreProjection {
  recordId: string
  nodeLabel: string
  source: 'userShared'
  expiresAtMs: number
  mine?: true
  mineRevision?: number
}

export interface RankListData extends CloudPageV1<RankListItem> {
  unavailableRecordIds: string[]
}

export interface RankStatusData {
  state: 'unpublished' | 'published' | 'withdrawn' | 'ended'
  recordId?: string
  expiresAtMs?: number
  revision: number
}

export interface ComparisonBasis {
  readonly asOfMs: number
  readonly sampleRevision: number
}

export interface SampleCounts {
  readonly sampleCount: number
  readonly downloadBelowCount: number
  readonly uploadBelowCount: number
}

export interface RankCompareData extends ScorePair, ComparisonBasis, SampleCounts {
  downloadPercentile: number | null
  uploadPercentile: number | null
}

export interface RankingFailure { ok: false, code: CloudErrorCode, issue?: CloudIssueV1 }
export type RankingResult<Data> = { ok: true, data: Data } | RankingFailure

export function isInputObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key))
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function isInRankingWindow(finishedAtMs: number, asOfMs: number): boolean {
  return asOfMs - rankingWindowMs < finishedAtMs && finishedAtMs <= asOfMs
}

export function failure(code: CloudErrorCode, field?: string, reason?: string): RankingFailure {
  return field && reason ? { ok: false, code, issue: { field, reason } } : { ok: false, code }
}
