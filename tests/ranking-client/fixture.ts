import type { SpeedHistoryRecord } from '../../src/features/history/index.ts'
import type { RankingScoreCatalog, ScoreReportV1 } from '../../src/features/ranking/index.ts'
import assert from 'node:assert/strict'
import { toScoreReport } from '../../src/features/ranking/index.ts'

export const NOW = 1_795_850_000_000
export const ROUND_ID = 'AAECAwQFBgcICQoLDA0ODw'

export const catalog: RankingScoreCatalog = {
  getCombination: ({ nodeId, methodId }) => nodeId === 'node-a' && methodId === 'method-wifi'
    ? { acceptsReports: true, networkTypes: ['wifi'], maxDownloadBps: 1e9, maxUploadBps: 1e9 }
    : undefined,
}

export function historyRecord(overrides: Partial<SpeedHistoryRecord> = {}): SpeedHistoryRecord {
  return {
    id: ROUND_ID,
    channelId: 'local-channel',
    nodeId: 'node-a',
    nodeLabel: '本机测速节点',
    methodId: 'method-wifi',
    completedAt: NOW - 500,
    networkType: 'wifi',
    downloadMbps: 123.456789123,
    uploadMbps: 9.0000001,
    latencyMs: 22.4,
    ...overrides,
  }
}

export function scoreReport(overrides: Partial<SpeedHistoryRecord> = {}): ScoreReportV1 {
  const score = toScoreReport(historyRecord(overrides), catalog)
  assert.ok(score)
  return score
}
