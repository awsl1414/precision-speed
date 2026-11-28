import type { ScoreNetworkType, ScorePair, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { HistoryPublication, SpeedHistoryRecord } from '../history/index.ts'
import type { RankingPublicationStatus } from './contracts.ts'
import { isScoreReport } from './validation.ts'

export interface RankingScoreCatalog {
  readonly getCombination: (pair: ScorePair) => {
    readonly acceptsReports: boolean
    readonly networkTypes: readonly ScoreNetworkType[]
    readonly maxDownloadBps: number
    readonly maxUploadBps: number
  } | undefined
}

export function toScoreReport(record: SpeedHistoryRecord, catalog: RankingScoreCatalog): ScoreReportV1 | null {
  const { id, completedAt, nodeId, methodId, networkType, downloadMbps, uploadMbps, latencyMs } = record
  if (typeof nodeId !== 'string' || typeof methodId !== 'string' || typeof id !== 'string' || id.startsWith('local-')
    || typeof downloadMbps !== 'number' || typeof uploadMbps !== 'number') {
    return null
  }
  const report: ScoreReportV1 = {
    v: 1,
    roundId: id,
    nodeId,
    methodId,
    finishedAtMs: completedAt,
    networkType,
    downloadBps: downloadMbps * 1_000_000,
    uploadBps: uploadMbps * 1_000_000,
    latencyMs,
  }
  if (!isScoreReport(report)) {
    return null
  }
  const combination = catalog.getCombination({ nodeId, methodId })
  if (!combination?.acceptsReports || !combination.networkTypes.includes(networkType)
    || report.downloadBps > combination.maxDownloadBps || report.uploadBps > combination.maxUploadBps) {
    return null
  }
  return report
}

export function toHistoryPublication(status: RankingPublicationStatus, asOfMs: number): HistoryPublication {
  if (status.state === 'unpublished') {
    return { status: 'private' }
  }
  if (status.state === 'ended' || status.expiresAtMs <= asOfMs) {
    return { status: 'expired', expiresAt: status.expiresAtMs }
  }
  return status.state === 'published' ? { status: 'published', expiresAt: status.expiresAtMs } : { status: 'withdrawn' }
}
