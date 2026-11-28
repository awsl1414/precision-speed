import type { ScoreCatalog } from './catalog.ts'
import type { RankingResult, RankingScope, ScoreNetworkType, ScoreProjection, ScoreReportV1 } from './model.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { failure, hasOnlyKeys, isId, isInputObject, isNonNegativeInteger, isPositiveFinite, rankingWindowMs, scoreNetworkTypes } from './model.ts'

const roundIdPattern = /^[\w-]{22}$/
const scoreKeys = ['v', 'roundId', 'nodeId', 'methodId', 'finishedAtMs', 'downloadBps', 'uploadBps', 'latencyMs', 'networkType', 'deviceModel']

export { createScoreCatalog } from './catalog.ts'
export type { ScoreCatalog, ScoreCombination } from './catalog.ts'

export interface ValidatedScoreReport {
  readonly report: ScoreReportV1
  readonly nodeLabel: string
  readonly expiresAtMs: number
}

function isNetworkType(value: unknown): value is ScoreNetworkType {
  return (scoreNetworkTypes as readonly unknown[]).includes(value)
}

export function isCanonicalRoundId(value: unknown): value is string {
  return typeof value === 'string' && roundIdPattern.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value
}

export function parseScoreReport(input: unknown): RankingResult<ScoreReportV1> {
  if (!isInputObject(input) || !hasOnlyKeys(input, scoreKeys)) {
    return failure('INVALID_SCORE', 'scoreReport', 'invalid_fields')
  }
  const { v, roundId, nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType, deviceModel } = input
  if (v !== 1) {
    return failure('INVALID_SCORE', 'scoreReport.v', 'unsupported_version')
  }
  if (!isCanonicalRoundId(roundId)) {
    return failure('INVALID_SCORE', 'scoreReport.roundId', 'invalid_round_id')
  }
  if (!isId(nodeId) || !isId(methodId)) {
    return failure('INVALID_SCORE', 'scoreReport', 'invalid_combination')
  }
  if (!isNonNegativeInteger(finishedAtMs) || finishedAtMs === 0) {
    return failure('INVALID_SCORE', 'scoreReport.finishedAtMs', 'invalid_finished_at')
  }
  if (!isPositiveFinite(downloadBps)) {
    return failure('INVALID_SCORE', 'scoreReport.downloadBps', 'invalid_rate')
  }
  if (!isPositiveFinite(uploadBps)) {
    return failure('INVALID_SCORE', 'scoreReport.uploadBps', 'invalid_rate')
  }
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 30_000) {
    return failure('INVALID_SCORE', 'scoreReport.latencyMs', 'invalid_latency')
  }
  if (!isNetworkType(networkType)) {
    return failure('INVALID_SCORE', 'scoreReport.networkType', 'invalid_network_type')
  }
  if (Object.hasOwn(input, 'deviceModel') && !isId(deviceModel)) {
    return failure('INVALID_SCORE', 'scoreReport.deviceModel', 'invalid_device_model')
  }
  const report: ScoreReportV1 = {
    v,
    roundId,
    nodeId,
    methodId,
    finishedAtMs,
    downloadBps,
    uploadBps,
    latencyMs: latencyMs || 0,
    networkType,
    ...(typeof deviceModel === 'string' ? { deviceModel } : {}),
  }
  return { ok: true, data: report }
}

export function validateAdmission(report: ScoreReportV1, catalog: ScoreCatalog, asOfMs: number): RankingResult<ValidatedScoreReport> {
  if (!isNonNegativeInteger(asOfMs)) {
    throw new Error('成绩接入时钟无效')
  }
  const combination = catalog.getCombination(report)
  if (!combination?.acceptsReports) {
    return failure('INVALID_SCORE', 'scoreReport', 'unregistered_combination')
  }
  if (!combination.networkTypes.includes(report.networkType)) {
    return failure('INVALID_SCORE', 'scoreReport.networkType', 'incompatible_network_type')
  }
  if (report.downloadBps > combination.maxDownloadBps) {
    return failure('INVALID_SCORE', 'scoreReport.downloadBps', 'rate_above_limit')
  }
  if (report.uploadBps > combination.maxUploadBps) {
    return failure('INVALID_SCORE', 'scoreReport.uploadBps', 'rate_above_limit')
  }
  if (report.deviceModel !== undefined && !catalog.hasDeviceModel(report.deviceModel)) {
    return failure('INVALID_SCORE', 'scoreReport.deviceModel', 'unregistered_device_model')
  }
  const expiresAtMs = report.finishedAtMs + rankingWindowMs
  if (report.finishedAtMs > asOfMs || !Number.isSafeInteger(expiresAtMs)) {
    return failure('INVALID_SCORE', 'scoreReport.finishedAtMs', 'invalid_finished_at')
  }
  return { ok: true, data: { report, nodeLabel: combination.nodeLabel, expiresAtMs } }
}

export function validateScoreReport(input: unknown, catalog: ScoreCatalog, asOfMs: number): RankingResult<ValidatedScoreReport> {
  const parsed = parseScoreReport(input)
  return parsed.ok ? validateAdmission(parsed.data, catalog, asOfMs) : parsed
}

export function hashRankingValues(domain: string, values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([domain, ...values])).digest('hex')
}

export function scoreKeyFor({ appId, environmentId }: RankingScope, canonicalRoundId: string): string {
  return hashRankingValues('precision.score.key.v1', [appId, environmentId, canonicalRoundId])
}

export function scoreReportDigest(report: ScoreReportV1): string {
  const { v, roundId, nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType, deviceModel } = report
  return hashRankingValues('precision.score.report.v1', [v, roundId, nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType, deviceModel ?? null])
}

export function projectScore({ nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType, deviceModel }: ScoreReportV1 | ScoreProjection): ScoreProjection {
  return {
    nodeId,
    methodId,
    finishedAtMs,
    downloadBps,
    uploadBps,
    latencyMs,
    networkType,
    ...(deviceModel === undefined ? {} : { deviceModel }),
  }
}
