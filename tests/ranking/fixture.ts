import type { RankingResult, RankingServiceOptions, RankingStore, ScoreCombination, ScoreReportV1 } from '../../server/modules/ranking/index.ts'
import type { CloudMutationV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createRankingService, createScoreCatalog } from '../../server/modules/ranking/index.ts'
import { createMemoryRankingStore } from './memory-store.ts'

export const startMs = 1_800_000_000_000
export const scope = { appId: 'fixture-app', environmentId: 'fixture-env' }
export const alice = { ...scope, openId: 'alice-wx' }
export const bob = { ...scope, openId: 'bob-wx' }
export const guest = { ...scope, openId: null }
export const combinations = [
  { nodeId: 'node-a', methodId: 'wifi-v1', nodeLabel: '测试节点 A', acceptsReports: true, networkTypes: ['wifi'], maxDownloadBps: 100_000, maxUploadBps: 50_000 },
  { nodeId: 'node-a', methodId: 'conservative-v1', nodeLabel: '测试节点 A', acceptsReports: true, networkTypes: ['2g', '3g', '4g', '5g', 'unknown'], maxDownloadBps: 10_000, maxUploadBps: 5_000 },
  { nodeId: 'node-b', methodId: 'wifi-v1', nodeLabel: '测试节点 B', acceptsReports: true, networkTypes: ['wifi'], maxDownloadBps: 100_000, maxUploadBps: 50_000 },
] as const satisfies readonly ScoreCombination[]
export const catalog = createScoreCatalog({ revision: 'fixture-v1', combinations, deviceModels: ['示例设备'] })

export function round(id: number): string {
  const bytes = Buffer.alloc(16, 0xAA)
  bytes.writeUInt32BE(id, 12)
  return bytes.toString('base64url')
}

export function report(id: number, override: Partial<ScoreReportV1> = {}): ScoreReportV1 {
  return {
    v: 1,
    roundId: round(id),
    nodeId: 'node-a',
    methodId: 'wifi-v1',
    finishedAtMs: startMs - 100,
    downloadBps: 1000,
    uploadBps: 1000,
    latencyMs: 12.3456789,
    networkType: 'wifi',
    ...override,
  }
}

export function data<Data>(result: RankingResult<Data>): Data {
  assert.ok(result.ok, JSON.stringify(result))
  return result.data
}

export function code(result: RankingResult<unknown>): string {
  assert.ok(!result.ok, JSON.stringify(result))
  return result.code
}

export function fixture(overrides: {
  wrapStore?: (store: RankingStore) => RankingStore
  publicationLimit?: number
  catalog?: RankingServiceOptions['catalog']
  allowComparison?: RankingServiceOptions['allowComparison']
} = {}) {
  let nowMs = startMs
  let request = 0
  const memory = createMemoryRankingStore(overrides.publicationLimit)
  const store = overrides.wrapStore?.(memory.store) ?? memory.store
  const options: RankingServiceOptions = {
    scope,
    catalog: overrides.catalog ?? catalog,
    store,
    cursorSigningKey: new Uint8Array(32).fill(19),
    now: () => nowMs,
    allowComparison: overrides.allowComparison ?? (async () => true),
    identity: {
      async authenticate(context, sessionToken) {
        if (sessionToken && context.openId === `${sessionToken}-wx`) {
          return { ok: true, data: { userId: `${sessionToken}-private-user-id`, nickname: sessionToken, expiresAtMs: Number.MAX_SAFE_INTEGER, canModerate: false } }
        }
        return { ok: false, code: 'AUTH_REQUIRED' }
      },
    },
  }
  const service = createRankingService(options)
  function mutation(overrides: Partial<CloudMutationV1> = {}): CloudMutationV1 {
    request += 1
    return { requestId: `request-${request}`, startedAtMs: nowMs, ...overrides }
  }
  return {
    service,
    store,
    options,
    mutation,
    inspect: memory.inspect,
    compare: (scoreReport: ScoreReportV1) => service.compare(guest, { scoreReport }),
    publish: (scoreReport: ScoreReportV1, expectedRevision = 0) => service.publish(alice, { scoreReport, expectedRevision }, mutation(), 'alice'),
    withdraw: (recordId: string, expectedRevision = 1) => service.withdraw(alice, { recordId, expectedRevision }, mutation(), 'alice'),
    setTime: (nextMs: number) => { nowMs = nextMs },
  }
}
