import type { CloudFailureV1, CloudRequestV1 } from '../../shared/cloud/index.ts'
import type { SpeedHistoryRecord } from '../../src/features/history/index.ts'
import type { RankCompareData, RankingScoreCatalog, RankListData, RankListItem, ScoreReportV1 } from '../../src/features/ranking/index.ts'
import assert from 'node:assert/strict'
import { createRankingClient, RANKING_WINDOW_MS, toScoreReport } from '../../src/features/ranking/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'

export const NOW = 1_795_850_000_000
export const ROUND_ID = 'AAECAwQFBgcICQoLDA0ODw'
export const RECORD_ID = 'a'.repeat(64)
export const SECOND_ID = 'b'.repeat(64)
export const TOKEN = 'current-session'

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

export function item(recordId = RECORD_ID, finishedAtMs = NOW - 500): RankListItem {
  return {
    recordId,
    nodeId: 'node-a',
    nodeLabel: '公开测速节点',
    source: 'userShared',
    methodId: 'method-wifi',
    finishedAtMs,
    expiresAtMs: finishedAtMs + RANKING_WINDOW_MS,
    networkType: 'wifi',
    downloadBps: 42e6,
    uploadBps: 12e6,
    latencyMs: 30,
  }
}

export function page(items: RankListItem[], overrides: Partial<RankListData> = {}): RankListData {
  return { items, nextCursor: null, asOfMs: NOW, unavailableRecordIds: [], ...overrides }
}

export function comparison(overrides: Partial<RankCompareData> = {}): RankCompareData {
  return {
    asOfMs: NOW,
    nodeId: 'node-a',
    methodId: 'method-wifi',
    sampleRevision: 20,
    sampleCount: 20,
    downloadBelowCount: 14,
    uploadBelowCount: 10,
    downloadPercentile: 70,
    uploadPercentile: 50,
    ...overrides,
  }
}

interface PendingCall {
  request: CloudRequestV1
  succeed: (data: unknown, serverTimeMs?: number) => void
  fail: (code: CloudFailureV1['error']['code'], retryable?: boolean, serverTimeMs?: number) => void
  disconnect: () => void
}

export function setupClient() {
  let now = NOW
  let initialized = 0
  let id = 0
  const calls: PendingCall[] = []
  const cloud = createWechatCloud({ enabled: true, env: 'test-env' }, {
    cloud: {
      init: () => { initialized += 1 },
      callFunction: ({ data: { precisionBusinessRequest: data } }) => new Promise((resolve, reject) => {
        const requestId = `request-${++id}`
        calls.push({
          request: data,
          succeed: (data, serverTimeMs = now) => resolve({ result: { ok: true, requestId, serverTimeMs, data } }),
          fail: (code, retryable = false, serverTimeMs = now) => resolve({
            result: { ok: false, requestId, serverTimeMs, error: { code, retryable } },
          }),
          disconnect: () => reject(new Error('offline')),
        })
      }),
    },
  })
  return {
    client: createRankingClient(cloud, () => now),
    setNow: (value: number) => { now = value },
    initialized: () => initialized,
    pending: () => calls.length,
    take() {
      const call = calls.shift()
      assert.ok(call)
      return call
    },
  }
}
