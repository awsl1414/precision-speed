import type { RankingRequestV1 } from '../../src/features/ranking/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 排行客户端与领域契约可用同一个 Node 内置运行器验证。
import { test as it } from 'node:test'
import { createRankingClient, RANKING_WINDOW_MS, toHistoryPublication, toScoreReport } from '../../src/features/ranking/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { catalog, comparison, historyRecord, item, NOW, page, RECORD_ID, ROUND_ID, scoreReport, SECOND_ID, setupClient, TOKEN } from './fixture.ts'

it('报送只投影已登记的本机原始成绩', () => {
  const record = { ...historyRecord(), ip: '192.0.2.1', endpoint: 'https://example.invalid/ping', deviceModel: '未登记型号' }
  const report = toScoreReport(record, catalog)
  assert.deepEqual(report, {
    v: 1,
    roundId: record.id,
    nodeId: 'node-a',
    methodId: 'method-wifi',
    finishedAtMs: record.completedAt,
    downloadBps: record.downloadMbps * 1_000_000,
    uploadBps: record.uploadMbps * 1_000_000,
    latencyMs: 22.4,
    networkType: 'wifi',
  })
  assert.equal(Buffer.from(record.id, 'base64url').length, 16)
  assert.equal(Buffer.from(record.id, 'base64url').toString('base64url'), record.id)

  for (const overrides of [
    { id: `${ROUND_ID.slice(0, -1)}x` },
    { id: `${ROUND_ID}=` },
    { id: `${ROUND_ID}\n` },
    { id: `local-${ROUND_ID.slice(6)}` },
    { nodeId: undefined },
    { methodId: undefined },
    { methodId: 'unregistered' },
    { networkType: '5g' },
    { uploadMbps: 0 },
    { downloadMbps: 1_001 },
    { completedAt: 1.5 },
    { latencyMs: Infinity },
  ] as const) {
    assert.equal(toScoreReport(historyRecord(overrides), catalog), null)
  }
  assert.equal(toScoreReport(record, {
    getCombination: () => ({ acceptsReports: false, networkTypes: ['wifi'], maxDownloadBps: 1e9, maxUploadBps: 1e9 }),
  }), null)
})

it('五个 V1 操作共用注入的云端口，回执返回当前公开状态', async () => {
  const sys = setupClient()
  const report = scoreReport()
  const mutation = { requestId: 'confirmed-attempt', startedAtMs: NOW }
  const expiresAtMs = report.finishedAtMs + RANKING_WINDOW_MS
  const first = sys.client.list({ limit: 10, checkRecordIds: [RECORD_ID, RECORD_ID] }, TOKEN)
  const compare = sys.client.compare(report)
  const status = sys.client.status(ROUND_ID, TOKEN)
  const publish = sys.client.publish(report, 0, TOKEN, mutation)
  const withdraw = sys.client.withdraw(RECORD_ID, 1, TOKEN, mutation)
  const calls = Array.from({ length: 5 }, () => sys.take())
  assert.deepEqual(calls.map(call => call.request), [
    { v: 1, op: 'ranking.list', input: { limit: 10, checkRecordIds: [RECORD_ID] }, sessionToken: TOKEN },
    { v: 1, op: 'ranking.compare', input: { scoreReport: report } },
    { v: 1, op: 'ranking.status', input: { roundId: ROUND_ID }, sessionToken: TOKEN },
    { v: 1, op: 'ranking.publish', input: { scoreReport: report, expectedRevision: 0 }, sessionToken: TOKEN, mutation },
    { v: 1, op: 'ranking.withdraw', input: { recordId: RECORD_ID, expectedRevision: 1 }, sessionToken: TOKEN, mutation },
  ] satisfies RankingRequestV1[])
  const statuses = [
    { state: 'unpublished', revision: 0 },
    { state: 'withdrawn', revision: 2, recordId: RECORD_ID, expiresAtMs },
    { state: 'published', revision: 3, recordId: RECORD_ID, expiresAtMs },
  ] as const
  const responses = [page([{ ...item(), mine: true }]), comparison(), ...statuses]
  calls.forEach((call, index) => call.succeed(responses[index]))
  const results = await Promise.all([first, compare, status, publish, withdraw])
  assert.deepEqual(results.map(result => result.ok && result.data), responses)
  assert.equal(sys.initialized(), 1)
  assert.deepEqual(toHistoryPublication(statuses[0], NOW), { status: 'private' })
  assert.deepEqual(toHistoryPublication(statuses[1], NOW), { status: 'withdrawn' })
  assert.deepEqual(toHistoryPublication(statuses[2], NOW), { status: 'published', expiresAt: expiresAtMs })
  assert.deepEqual(toHistoryPublication(statuses[2], expiresAtMs), { status: 'expired', expiresAt: expiresAtMs })
})

it('只在旧服务拒绝本人投影参数后退回原 V1 列表', async () => {
  const inputs: unknown[] = []
  const cloud = createWechatCloud({ enabled: true, env: 'fixture' }, {
    cloud: {
      init() {},
      async callFunction({ data: { precisionBusinessRequest: data } }) {
        inputs.push(data.input)
        const projection = data.input as { includeMineRevision?: true }
        return {
          result: {
            requestId: 'fixture',
            serverTimeMs: NOW,
            ...(projection.includeMineRevision
              ? { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'input', reason: 'invalid_list_input' }] } }
              : { ok: true, data: page([{ ...item(), mine: true }]) }),
          },
        }
      },
    },
  })
  const client = createRankingClient(cloud, () => NOW)
  const result = await client.list({ limit: 10, includeMineRevision: true }, TOKEN)
  assert.deepEqual(inputs, [{ limit: 10, includeMineRevision: true }, { limit: 10 }])
  assert.ok(result.ok)
  assert.equal(result.data.items[0].mineRevision, undefined)
})

it('丢弃超出契约、错配或泄露字段的成功回执', async () => {
  const sys = setupClient()
  const report = scoreReport()
  const itemWithIp = { ...item(), ip: '192.0.2.1' }
  const cases = [
    [() => sys.client.list(), page([itemWithIp])],
    [() => sys.client.list(), page([{ ...item(), mine: true }])],
    [() => sys.client.list({}, TOKEN), page([{ ...item(), mine: true, mineRevision: 3 }])],
    [() => sys.client.list({ includeMineRevision: true }, TOKEN), page([{ ...item(), mineRevision: 3 }])],
    [() => sys.client.list({ includeMineRevision: true }, TOKEN), page([{ ...item(), mine: true, mineRevision: 0 }])],
    [() => sys.client.list(), page([], { unavailableRecordIds: [RECORD_ID] })],
    [() => sys.client.list(), page([item(RECORD_ID, NOW - RANKING_WINDOW_MS)])],
    [() => sys.client.list({ cursor: 'page-2' }), page([], { nextCursor: 'page-2' })],
    [() => sys.client.compare(report), { ...comparison(), methodId: 'another-method' }],
    [() => sys.client.compare(report), comparison({ sampleCount: 19 })],
    [() => sys.client.compare(report), comparison({ downloadPercentile: 69 })],
    [() => sys.client.status(ROUND_ID, TOKEN), { state: 'published', revision: 1, recordId: RECORD_ID }],
    [() => sys.client.status(ROUND_ID, TOKEN), { state: 'unpublished', revision: 1 }],
    [() => sys.client.withdraw(RECORD_ID, 1, TOKEN, { requestId: 'mutation', startedAtMs: NOW }), {
      state: 'withdrawn',
      revision: 2,
      recordId: SECOND_ID,
      expiresAtMs: NOW + RANKING_WINDOW_MS,
    }],
  ] as const
  for (const [start, data] of cases) {
    const result = start()
    sys.take().succeed(data, NOW + 8_000)
    assert.deepEqual(await result, {
      ok: false,
      kind: 'invalid-response',
      outcome: data === cases.at(-1)?.[1] ? 'unknown' : 'rejected',
      error: { code: 'UNAVAILABLE', retryable: true },
    })
  }
  assert.equal(sys.client.getClockOffsetMs(), null)
})

it('百分位在大样本整数边界与服务端精确向下取整一致', async () => {
  const sys = setupClient()
  const count = Number.MAX_SAFE_INTEGER
  const below = Number(BigInt(count) * 67n / 100n)
  const result = sys.client.compare(scoreReport())
  const data = comparison({ sampleCount: count, downloadBelowCount: below, downloadPercentile: 66, uploadBelowCount: count, uploadPercentile: 100 })
  sys.take().succeed(data)
  assert.deepEqual(await result, { ok: true, data, requestId: 'request-1', serverTimeMs: NOW })
})

it('传输失败保留未知写入结果，首次及重试使用相同确认参数', async () => {
  const sys = setupClient()
  const report = scoreReport()
  const mutation = { requestId: 'original-attempt', startedAtMs: NOW }
  const first = sys.client.publish(report, 0, TOKEN, mutation)
  const lost = sys.take()
  lost.disconnect()
  assert.deepEqual(await first, { ok: false, kind: 'transport', outcome: 'unknown', error: { code: 'UNAVAILABLE', retryable: true } })

  const check = sys.client.status(ROUND_ID, TOKEN)
  const status = { state: 'published', recordId: RECORD_ID, revision: 1, expiresAtMs: report.finishedAtMs + RANKING_WINDOW_MS }
  sys.take().succeed(status)
  assert.deepEqual(await check, { ok: true, data: status, requestId: 'request-2', serverTimeMs: NOW })
  const second = sys.client.publish(report, 0, TOKEN, mutation)
  const retried = sys.take()
  assert.deepEqual(retried.request, lost.request)
  retried.fail('CONFLICT')
  assert.deepEqual(await second, {
    ok: false,
    kind: 'business',
    outcome: 'rejected',
    error: { code: 'CONFLICT', retryable: false },
    requestId: 'request-3',
    serverTimeMs: NOW,
  })
  const unavailable = createRankingClient(createWechatCloud({}, {}), () => NOW)
  const notConfigured = await unavailable.publish(report, 0, TOKEN, mutation)
  assert.equal(notConfigured.ok || notConfigured.kind, 'not-configured')
  assert.equal(notConfigured.ok || notConfigured.outcome, 'rejected')
  assert.equal(sys.pending(), 0)
})

it('非法本机轮次及包含多余字段的报告在云调用前拦截', async () => {
  const sys = setupClient()
  const report = { ...scoreReport(), endpoint: 'https://example.invalid/ping' }
  const invalid = await sys.client.compare(report)
  assert.equal(invalid.ok || invalid.error.code, 'INVALID_SCORE')
  const local = await sys.client.status(`local-${ROUND_ID.slice(6)}`, TOKEN)
  assert.equal(local.ok || local.error.code, 'BAD_REQUEST')
  assert.equal(sys.pending(), 0)
})

it('从已校验回执估计时钟偏移，晚到的旧调用不能重置偏移', async () => {
  const sys = setupClient()
  const earlier = sys.client.list()
  const stale = sys.take()
  sys.setNow(NOW + 200)
  const recent = sys.client.list()
  sys.setNow(NOW + 400)
  sys.take().fail('RATE_LIMITED', true, NOW + 1_300)
  await recent
  assert.equal(sys.client.getClockOffsetMs(), 1_000)
  stale.succeed(page([]), NOW - 30_000)
  await earlier
  assert.equal(sys.client.serverNowMs(), NOW + 1_400)
})
