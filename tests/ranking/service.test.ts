import type { RankingStore, ScoreReportV1 } from '../../server/modules/ranking/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 排行契约沿用 Node 内置运行器，便于适配器复跑测试。
import { test as it } from 'node:test'
import { createRankingService, createScoreCatalog, openSampleRevision, prepareScoreClaim, rankingWindowMs, scoreKeyFor, summarizeComparison, validateScoreReport } from '../../server/modules/ranking/index.ts'
import { alice, bob, catalog, code, combinations, data, fixture, guest, report, scope, startMs } from './fixture.ts'

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

it('接入只接受规范轮次、登记组合和原始有限数值', () => {
  const valid = report(1, { downloadBps: 1.00000000000001, uploadBps: 50_000, latencyMs: 30_000, deviceModel: '示例设备', finishedAtMs: startMs })
  assert.deepEqual(data(validateScoreReport(valid, catalog, startMs)), {
    report: valid,
    expiresAtMs: startMs + rankingWindowMs,
    nodeLabel: '测试节点 A',
  })
  assert.equal(data(validateScoreReport({ ...valid, latencyMs: -0 }, catalog, startMs)).report.latencyMs, 0)
  assert.ok(validateScoreReport(report(1, { finishedAtMs: 1 }), catalog, startMs).ok)
  assert.ok(validateScoreReport(report(1, { methodId: 'conservative-v1', networkType: 'unknown' }), catalog, startMs).ok)
  const badValues: unknown[] = [null, [], Object.create(valid)]
  const invalidFields: Record<string, unknown>[] = [
    { v: '1' },
    { v: 2 },
    { roundId: `${valid.roundId}=` },
    { roundId: `${valid.roundId.slice(0, -1)}h` },
    { roundId: `${valid.roundId}\n` },
    { roundId: 'manual-id' },
    { nodeId: 'unregistered' },
    { methodId: 'unregistered' },
    { nodeId: 'node-b', methodId: 'conservative-v1', networkType: '4g' },
    { networkType: '4g' },
    { networkType: 'offline' },
    { finishedAtMs: startMs + 1 },
    { finishedAtMs: 0 },
    { finishedAtMs: 1.5 },
    { finishedAtMs: String(startMs) },
    { downloadBps: 0 },
    { downloadBps: 100_000.01 },
    { downloadBps: Infinity },
    { downloadBps: '100' },
    { uploadBps: -1 },
    { uploadBps: 50_000.01 },
    { uploadBps: NaN },
    { latencyMs: -0.001 },
    { latencyMs: 30_000.01 },
    { latencyMs: Infinity },
    { deviceModel: 'unknown' },
    { deviceModel: ' 示例设备' },
    { deviceModel: undefined },
    { nodeLabel: '由服务端取登记名称' },
    { source: 'verified' },
    { ip: '192.0.2.9' },
    { receipt: 'untrusted' },
  ]
  badValues.push(...invalidFields.map(fields => ({ ...valid, ...fields })))
  for (const invalid of badValues) {
    assert.equal(code(validateScoreReport(invalid, catalog, startMs)), 'INVALID_SCORE')
  }
  assert.notEqual(scoreKeyFor(scope, valid.roundId), scoreKeyFor({ ...scope, environmentId: 'other' }, valid.roundId))
})

it('比较排除自身、精确处理并列、严格窗口及 19／20 样本，并隔离节点和口径', async () => {
  const f = fixture()
  const own = report(1)
  data(await f.publish(own))
  data(await f.publish(report(2, { finishedAtMs: startMs - rankingWindowMs + 1, downloadBps: 0.01 })))
  data(await f.publish(report(3, { nodeId: 'node-b', downloadBps: 0.01 })))
  data(await f.publish(report(4, { methodId: 'conservative-v1', networkType: '4g', downloadBps: 0.01 })))
  for (let i = 0; i < 19; i += 1) {
    data(await f.publish(report(10 + i, {
      downloadBps: i < 10 ? 999.99999 : i < 15 ? 1000 : 1000.00001,
      uploadBps: i < 7 ? 1000.00001 : i < 13 ? 1000 : 999.99999,
      ...(i % 2 ? { deviceModel: '示例设备' } : {}),
    })))
  }
  f.setTime(startMs + 1)
  const before = f.inspect()
  assert.deepEqual(data(await f.compare(own)), {
    asOfMs: startMs + 1,
    sampleRevision: 21,
    nodeId: own.nodeId,
    methodId: own.methodId,
    sampleCount: 19,
    downloadBelowCount: 10,
    uploadBelowCount: 6,
    downloadPercentile: null,
    uploadPercentile: null,
  })
  assert.deepEqual(f.inspect(), before)
  assert.equal(code(await f.compare(report(2, { finishedAtMs: startMs - rankingWindowMs + 1 }))), 'SCORE_EXPIRED')
  data(await f.publish(report(31, { finishedAtMs: startMs + 1, downloadBps: 999.99999 })))
  assert.deepEqual(data(await f.compare(own)), {
    asOfMs: startMs + 1,
    sampleRevision: 22,
    nodeId: own.nodeId,
    methodId: own.methodId,
    sampleCount: 20,
    downloadBelowCount: 11,
    uploadBelowCount: 6,
    downloadPercentile: 55,
    uploadPercentile: 30,
  })
  const cellular = { methodId: 'conservative-v1', networkType: 'unknown' } as const
  data(await f.publish(report(32, cellular)))
  assert.equal(data(await f.compare(report(33, cellular))).sampleCount, 2)
  const count = Number.MAX_SAFE_INTEGER
  assert.equal(summarizeComparison(own, { asOfMs: startMs, sampleRevision: 22 }, {
    sampleCount: count,
    downloadBelowCount: count - 1,
    uploadBelowCount: count,
  }).downloadPercentile, 99)
})

it('撤回和重新公开跨越聚合读时，旧版本仍可复算且新请求读到新版本', async () => {
  const reachedCount = gate()
  const releaseCount = gate()
  let pause = true
  const f = fixture({
    wrapStore: store => ({
      ...store,
      async countSamples(query) {
        if (pause) {
          pause = false
          reachedCount.open()
          await releaseCount.promise
        }
        return store.countSamples(query)
      },
    }),
  })
  const shared = report(1, { downloadBps: 999.9999999 })
  const tested = report(2)
  const published = data(await f.publish(shared))
  assert.ok(published.recordId)
  const inFlight = f.compare(tested)
  await reachedCount.promise
  assert.equal(data(await f.withdraw(published.recordId)).revision, 2)
  releaseCount.open()
  const old = data(await inFlight)
  assert.equal(old.sampleRevision, 1)
  assert.equal(old.sampleCount, 1)
  assert.equal(old.downloadBelowCount, 1)
  assert.equal(data(await f.compare(tested)).sampleCount, 0)
  assert.equal(data(await f.compare(tested)).sampleRevision, 2)

  f.setTime(startMs + 1)
  const republished = data(await f.publish(shared, 2))
  assert.equal(republished.recordId, published.recordId)
  assert.equal(republished.expiresAtMs, published.expiresAtMs)
  assert.equal(data(await f.compare(tested)).sampleRevision, 3)
  assert.equal(data(await f.compare(tested)).sampleCount, 1)
  assert.deepEqual(await f.service.recalculateComparison(tested, old), old)
  assert.deepEqual([...f.inspect().intervals.values()].map(interval => [interval.fromRevision, interval.toRevision, interval.purgeAtMs]), [
    [1, 2, shared.finishedAtMs + 2 * rankingWindowMs],
    [3, openSampleRevision, shared.finishedAtMs + 2 * rankingWindowMs],
  ])
  await assert.rejects(f.service.recalculateComparison(tested, { ...old, sampleRevision: 4 }), /尚未提交/)
  f.setTime(startMs + rankingWindowMs)
  await assert.rejects(f.service.recalculateComparison(tested, old), /留存期限/)
})

it('并发重复、同键不同负载、跨账号和旧版本提交遵守幂等与所有权', async () => {
  const f = fixture()
  const score = report(1, { downloadBps: 123.456789123456, deviceModel: '示例设备' })
  const input = { scoreReport: score, expectedRevision: 0 }
  const mutation = f.mutation()
  const apply = () => f.service.publish(alice, input, mutation, 'alice')
  const [first, replay, competitor] = await Promise.all([apply(), apply(), f.service.publish(bob, input, mutation, 'bob')])
  const published = data(first)
  assert.deepEqual(data(replay), published)
  assert.equal(code(competitor), 'INVALID_SCORE')
  assert.equal(f.inspect().claims.size, 1)
  assert.equal(f.inspect().records.size, 1)
  assert.equal(f.inspect().intervals.size, 1)
  assert.equal(f.inspect().receipts.size, 1)
  assert.equal(f.inspect().quotas.get('alice-private-user-id'), 1)
  assert.ok(published.recordId)
  const recordId = published.recordId
  assert.equal(code(await f.service.publish(alice, { ...input, expectedRevision: 1 }, mutation, 'alice')), 'CONFLICT')
  assert.equal(code(await f.service.publish(alice, input, { ...mutation, startedAtMs: startMs - 1 }, 'alice')), 'CONFLICT')
  assert.equal(code(await f.publish({ ...score, downloadBps: score.downloadBps + 0.000001 }, 1)), 'INVALID_SCORE')
  assert.equal(code(await f.publish(score)), 'CONFLICT')
  assert.deepEqual(data(await f.publish(score, 1)), published)
  assert.equal(f.inspect().intervals.size, 1)

  assert.equal(code(await f.service.status(bob, { roundId: score.roundId }, 'alice')), 'AUTH_REQUIRED')
  assert.deepEqual(data(await f.service.status(bob, { roundId: score.roundId }, 'bob')), { state: 'unpublished', revision: 0 })
  assert.equal(code(await f.service.withdraw(bob, { recordId, expectedRevision: 1 }, f.mutation(), 'bob')), 'NOT_FOUND')
  assert.equal(code(await f.withdraw(recordId, 0)), 'CONFLICT')
  const withdrawInput = { recordId, expectedRevision: 1 }
  const withdrawMutation = f.mutation()
  const withdraw = () => f.service.withdraw(alice, withdrawInput, withdrawMutation, 'alice')
  const withdrawals = await Promise.all([withdraw(), withdraw(), f.withdraw(recordId)])
  assert.ok(withdrawals.every(result => result.ok && result.data.revision === 2 && result.data.state === 'withdrawn'))
  assert.equal(data(await apply()).state, 'withdrawn')
  assert.equal(f.inspect().clocks.values().next().value, 2)
  assert.deepEqual(data(await f.service.list(guest, {})).items, [])

  const [republication, conflict] = await Promise.all([f.publish(score, 2), f.publish(score, 2)])
  assert.equal(data(republication).revision, 3)
  assert.equal(code(conflict), 'CONFLICT')
  assert.equal(data(await withdraw()).state, 'published')
  assert.equal(data(await withdraw()).revision, 3)
  assert.equal(data(await f.service.status(alice, { roundId: score.roundId }, 'alice')).recordId, recordId)
  assert.deepEqual(data(await f.service.list(alice, {}, 'alice')).items, [{
    recordId,
    nodeId: score.nodeId,
    methodId: score.methodId,
    nodeLabel: '测试节点 A',
    source: 'userShared',
    finishedAtMs: score.finishedAtMs,
    expiresAtMs: score.finishedAtMs + rankingWindowMs,
    downloadBps: score.downloadBps,
    uploadBps: score.uploadBps,
    latencyMs: score.latencyMs,
    networkType: score.networkType,
    deviceModel: score.deviceModel,
    mine: true,
  }])
  for (const [context, token] of [[guest, undefined], [bob, 'bob'], [alice, 'expired']] as const) {
    assert.equal(Object.hasOwn(data(await f.service.list(context, {}, token)).items[0], 'mine'), false)
  }
})

it('到期即时结束、原请求读当前状态，清理后仍能核对，退役仍可撤回', async () => {
  const f = fixture()
  const score = report(1)
  const mutation = f.mutation()
  const input = { scoreReport: score, expectedRevision: 0 }
  const published = data(await f.service.publish(alice, input, mutation, 'alice'))
  const another = data(await f.publish(report(2)))
  assert.ok(published.recordId && published.expiresAtMs && another.recordId)
  const { recordId, expiresAtMs } = published
  f.setTime(expiresAtMs - 1)
  assert.equal(data(await f.service.status(alice, { roundId: score.roundId }, 'alice')).state, 'published')
  const retiredCatalog = createScoreCatalog({ revision: 'retired-fixture', deviceModels: [], combinations: combinations.map(pair => ({ ...pair, acceptsReports: false })) })
  const retired = createRankingService({ ...f.options, catalog: retiredCatalog })
  assert.equal(code(await retired.compare(guest, { scoreReport: score })), 'INVALID_SCORE')
  assert.equal(data(await retired.list(guest, {})).items.length, 2)
  assert.equal(data(await retired.withdraw(alice, { recordId: another.recordId, expectedRevision: 1 }, f.mutation(), 'alice')).state, 'withdrawn')
  f.setTime(expiresAtMs)
  assert.equal(code(await f.publish(score, 1)), 'SCORE_EXPIRED')
  const ended = { state: 'ended', recordId, expiresAtMs, revision: 1 }
  assert.deepEqual(data(await f.service.publish(alice, input, mutation, 'alice')), ended)
  assert.deepEqual(data(await f.withdraw(recordId, 0)), ended)
  assert.deepEqual(data(await f.service.list(guest, { checkRecordIds: [recordId] })).unavailableRecordIds, [recordId])
  await f.store.transaction(transaction => transaction.putRecord({ ...published, recordId, expiresAtMs, state: 'ended', ownerId: 'alice-private-user-id' }))
  assert.deepEqual(data(await f.service.status(alice, { roundId: score.roundId }, 'alice')), ended)
  assert.equal(f.inspect().clocks.values().next().value, 3)
})

it('授权和额度失败无写入，事务中途失败回滚登记、版本、样本、额度与回执', async () => {
  let failCommit = true
  const wrapStore = (store: RankingStore): RankingStore => ({
    ...store,
    transaction: work => store.transaction(async (transaction) => {
      const result = await work(transaction)
      if (failCommit) {
        failCommit = false
        throw new Error('模拟提交失败')
      }
      return result
    }),
  })
  const f = fixture({ publicationLimit: 1, wrapStore, allowComparison: async context => context.openId !== null })
  const scoreReport = report(1)
  const input = { scoreReport, expectedRevision: 0 }
  const mutation = f.mutation()
  assert.equal(code(await f.service.publish(guest, input, mutation)), 'AUTH_REQUIRED')
  assert.equal(code(await f.service.compare({ ...alice, appId: 'other' }, { scoreReport })), 'FORBIDDEN')
  assert.equal(code(await f.compare(scoreReport)), 'RATE_LIMITED')
  assert.equal(code(await f.service.publish(alice, input, undefined, 'alice')), 'BAD_REQUEST')
  await assert.rejects(f.service.publish(alice, input, mutation, 'alice'), /模拟提交失败/)
  assert.ok(Object.values(f.inspect()).every(collection => collection.size === 0))
  assert.equal(data(await f.service.publish(alice, input, mutation, 'alice')).state, 'published')
  assert.equal(data(await f.service.publish(alice, input, mutation, 'alice')).state, 'published')
  assert.equal(code(await f.publish(report(2))), 'RATE_LIMITED')
  assert.equal(f.inspect().claims.size, 1)
  assert.equal(f.inspect().receipts.size, 1)
  assert.equal(data(await f.service.compare(alice, { scoreReport: report(2) })).sampleCount, 1)
})

it('请求窗口接受五分钟设备偏差，过期请求不重放，事务重试使用当次时间', async () => {
  const f = fixture()
  const submit = (scoreReport: ScoreReportV1, startedAtMs: number) => f.service.publish(alice, { scoreReport, expectedRevision: 0 }, f.mutation({ startedAtMs }), 'alice')
  assert.equal(code(await submit(report(1), startMs + 300_001)), 'REQUEST_EXPIRED')
  assert.equal(code(await submit(report(1), startMs - rankingWindowMs)), 'REQUEST_EXPIRED')
  assert.equal(data(await submit(report(1), startMs - rankingWindowMs + 1)).state, 'published')
  assert.equal(data(await submit(report(2), startMs + 300_000)).state, 'published')
  const mutation = f.mutation()
  const input = { scoreReport: report(3), expectedRevision: 0 }
  const published = data(await f.service.publish(alice, input, mutation, 'alice'))
  assert.equal(data(await f.service.publish(alice, input, mutation, 'alice')).recordId, published.recordId)
  f.setTime(startMs + rankingWindowMs)
  assert.equal(code(await f.service.publish(alice, input, mutation, 'alice')), 'REQUEST_EXPIRED')

  let attempt = 0
  const nearExpiry = report(4, { finishedAtMs: startMs - rankingWindowMs + 1 })
  const retry = fixture({ wrapStore: store => ({
    ...store,
    async transaction(work) {
      try {
        return await store.transaction(async (transaction) => {
          await work(transaction)
          throw new Error('模拟版本冲突')
        })
      }
      catch {
        attempt += 1
        retry.setTime(startMs + 1)
        return store.transaction(work)
      }
    },
  }) })
  assert.equal(code(await retry.publish(nearExpiry)), 'SCORE_EXPIRED')
  assert.equal(attempt, 1)
  assert.ok(Object.values(retry.inspect()).every(collection => collection.size === 0))
})

it('附件事务可沿用已过排行窗口的校验和轮次登记，无排行副作用', async () => {
  const f = fixture()
  const legacy = report(1, { finishedAtMs: startMs - rankingWindowMs })
  const validated = data(validateScoreReport(legacy, catalog, startMs))
  await f.store.transaction(async (transaction) => {
    const { newClaim } = data(await prepareScoreClaim(transaction, scope, validated, 'alice-private-user-id', startMs))
    assert.ok(newClaim)
    await transaction.insertScoreClaim(newClaim)
  })
  await f.store.transaction(async (transaction) => {
    assert.equal(data(await prepareScoreClaim(transaction, scope, validated, 'alice-private-user-id', startMs + 1)).newClaim, null)
    assert.equal(code(await prepareScoreClaim(transaction, scope, validated, 'bob-private-user-id', startMs + 1)), 'INVALID_SCORE')
  })
  assert.equal(code(await f.publish(legacy)), 'SCORE_EXPIRED')
  assert.equal(f.inspect().records.size, 0)
  assert.equal(f.inspect().intervals.size, 0)
  assert.deepEqual(data(await f.service.status(alice, { roundId: legacy.roundId }, 'alice')), { state: 'unpublished', revision: 0 })
})
