import type { SpeedHistoryRecord } from '../../src/features/history/index.ts'
import type { BoardRequest, BoardResponse } from '../../src/features/ranking/anonymous-board.ts'
import type { ComparisonRequest } from '../../src/features/ranking/anonymous-comparison.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { provenanceScopeKey } from '../../src/features/history/index.ts'
import { composeAnonymousRankingPage } from '../../src/features/ranking/anonymous-ranking-page.ts'
import { readProvenanceEvidence } from '../../src/features/ranking/provenance-evidence.ts'

// 这组用例只验证「比较资格从本机成绩的持久溯源读取」这一条链路。
// 溯源由谁写入另见 tests/speed-test-home/reporting-dispatch.test.ts。
const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const NOW = 1_795_000_000_000
const COMPLETED_AT = NOW - 60_000
const RETAINED_UNTIL = NOW + 30 * 24 * 60 * 60 * 1_000

const scopeKey = provenanceScopeKey({
  deployment: 'fixture-deploy',
  apiTarget: ORIGIN,
  appId: '00000000-0000-4000-8000-000000000001',
  subjectKind: 'member',
  subjectId: 'subject-a',
})

const base = {
  id: 'local-v1-1795000000000-fixture-1',
  source: 'v1-local' as const,
  nodeId: 'site-a',
  nodeLabel: '上海测速节点',
  completedAt: COMPLETED_AT,
  networkType: 'wifi' as const,
  latencyMs: 19,
  downloadMbps: 0.512,
  uploadMbps: 1.024,
}

const defaultRemote = {
  resultId: '11111111-1111-4111-8111-111111111111',
  resultRevision: 'fixture-result-1',
  comparisonKey: 'fixture-comparison-key',
  retainedUntilMs: RETAINED_UNTIL,
  summary: {
    nodeId: 'site-a',
    methodId: 'speedtest-cn-v3',
    completedAtMs: COMPLETED_AT,
    downloadBps: 512_000,
    uploadBps: 1_024_000,
    latencyMs: 19,
  },
  scope: scopeKey,
}

function remote(patch: Record<string, unknown> = {}) {
  return { ...defaultRemote, ...patch }
}

function record(provenance?: ReturnType<typeof remote>): SpeedHistoryRecord {
  return { ...base, ...(provenance ? { remote: provenance } : {}) } as SpeedHistoryRecord
}

test('有溯源即可比较：用绑定里的原始读数与比较凭证给出资格', () => {
  assert.deepEqual(readProvenanceEvidence(record(remote()), scopeKey, NOW), {
    summary: {
      nodeId: 'site-a',
      methodId: 'speedtest-cn-v3',
      completedAtMs: COMPLETED_AT,
      downloadBps: 512_000,
      uploadBps: 1_024_000,
      latencyMs: 19,
    },
    attribution: { status: 'saved', comparisonKey: 'fixture-comparison-key', retainedUntilMs: RETAINED_UNTIL },
  })
})

test('无溯源不可比较：未保存到远端的成绩不提供资格', () => {
  assert.equal(readProvenanceEvidence(record(), scopeKey, NOW), undefined)
})

test('保留期已过时旧绑定不再提供资格', () => {
  const expired = record(remote({ retainedUntilMs: NOW }))
  assert.equal(readProvenanceEvidence(expired, scopeKey, NOW), undefined)
})

test('作用域不匹配时旧绑定不能借给当前主体', () => {
  const otherScope = provenanceScopeKey({
    deployment: 'fixture-deploy',
    apiTarget: ORIGIN,
    appId: '00000000-0000-4000-8000-000000000001',
    subjectKind: 'member',
    subjectId: 'subject-b',
  })
  assert.equal(readProvenanceEvidence(record(remote()), otherScope, NOW), undefined)
})

test('完成时刻对不上时按无效绑定处理', () => {
  const mismatched = record(remote({ summary: { ...defaultRemote.summary, completedAtMs: COMPLETED_AT - 1 } }))
  assert.equal(readProvenanceEvidence(mismatched, scopeKey, NOW), undefined)
})

function harness(records: readonly SpeedHistoryRecord[]) {
  const calls: (BoardRequest | ComparisonRequest)[] = []
  const transport = (request: BoardRequest | ComparisonRequest) => {
    calls.push(request)
    const reply = Promise.withResolvers<BoardResponse>()
    return { result: reply.promise, cancel() {} }
  }
  const page = composeAnonymousRankingPage({
    origin: ORIGIN,
    app: APP,
    clock: { nowMs: () => NOW, schedule: () => () => {} },
    readHistory: () => ({ status: 'ready', value: records }),
    trusted: {
      maxClockSkewMs: 0,
      board: transport,
      comparison: {
        transport,
        readEvidence: candidate => readProvenanceEvidence(candidate, scopeKey, NOW),
      },
    },
  })
  page.show(() => {})
  return { page, calls }
}

test('页面资格跟随溯源：有绑定可进入比较，无绑定停在 registration 且不发请求', () => {
  const bound = harness([record(remote())])
  assert.equal(bound.page.getSnapshot().comparison.status, 'available')
  assert.equal(bound.page.getSnapshot().comparison.canSend, true)

  const unbound = harness([record()])
  assert.equal(unbound.page.getSnapshot().comparison.status, 'registration')
  assert.equal(unbound.page.getSnapshot().comparison.canSend, false)
  assert.deepEqual(unbound.calls.filter(call => call.url.endsWith('/comparisons')), [])
})
