import type { SpeedHistoryRecord } from '../../src/features/history/index.ts'
import type { RankingPageSnapshot } from '../../src/features/ranking/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 排行客户端与领域契约可用同一个 Node 内置运行器验证。
import { test as it } from 'node:test'
import { createRankingPageState, nextDownloadTarget, RANKING_WINDOW_MS } from '../../src/features/ranking/index.ts'
import { formatRankingMetrics, formatRankingTime, toResultComparison } from '../../src/features/ranking/presentation.ts'
import { rankingScoreCatalog, registerRankingScoreCatalog } from '../../src/features/ranking/ranking-services.ts'
import { createRankingRuntime } from '../../src/features/ranking/view-state.ts'
import { catalog, comparison, historyRecord, item, NOW, page, RECORD_ID, ROUND_ID, scoreReport, SECOND_ID, setupClient, TOKEN } from './fixture.ts'

const THIRD_ID = 'c'.repeat(64)

const flushCalls = () => new Promise<void>(resolve => setImmediate(resolve))

function setupPage(initialRecords: SpeedHistoryRecord[] = [], options?: Partial<Parameters<typeof createRankingPageState>[0]>) {
  let records = initialRecords
  const cloud = setupClient()
  const ranking = createRankingPageState({
    client: cloud.client,
    history: { list: () => ({ status: 'ready', value: records }) },
    catalog,
    ...options,
  })
  return {
    ...cloud,
    ranking,
    setRecords(next: SpeedHistoryRecord[]) {
      records = next
    },
  }
}

it('整页刷新并行查询，最新一条可比记录从完整登记和窗口中选择', async () => {
  const olderId = `B${ROUND_ID.slice(1)}`
  const sys = setupPage([
    historyRecord({ id: olderId, completedAt: NOW - 1_000 }),
    historyRecord({ completedAt: NOW - RANKING_WINDOW_MS }),
    historyRecord({ id: 'local-1234', completedAt: NOW - 1 }),
    historyRecord({ completedAt: NOW + 1 }),
    historyRecord({ methodId: 'retired', completedAt: NOW - 5 }),
    historyRecord(),
  ])
  const refresh = sys.ranking.refresh()
  const list = sys.take()
  const compare = sys.take()
  assert.equal(list.request.op, 'ranking.list')
  assert.deepEqual(compare.request.input, { scoreReport: scoreReport() })
  assert.equal(sys.ranking.getSnapshot().comparison.status, 'loading')

  compare.succeed(comparison({ sampleCount: 19, downloadPercentile: null, uploadPercentile: null }))
  await flushCalls()
  const narrow = sys.ranking.getSnapshot()
  assert.equal(narrow.list.activity, 'refresh')
  assert.equal(narrow.comparison.status, 'insufficient')
  assert.equal('record' in narrow.comparison && narrow.comparison.record.downloadMbps, historyRecord().downloadMbps)
  list.disconnect()
  await refresh
  const failedList = sys.ranking.getSnapshot()
  assert.deepEqual(failedList.list.items, [])
  assert.equal(failedList.list.failure?.kind, 'transport')
  assert.equal(failedList.list.updatedAtMs, null)
  assert.equal(failedList.comparison.status, 'insufficient')

  const reloaded = sys.ranking.refreshList()
  sys.take().succeed(page([]))
  await reloaded
  assert.equal(sys.ranking.getSnapshot().list.failure, null)
  assert.equal(sys.ranking.getSnapshot().list.updatedAtMs, NOW)
})

it('对比断网保留实测值，重试只加载对比并返回对应下载目标', async () => {
  const sys = setupPage([historyRecord()])
  const original = sys.ranking.refreshComparison()
  sys.take().disconnect()
  await original
  const failed = sys.ranking.getSnapshot().comparison
  assert.equal(failed.status, 'failed')
  assert.equal('record' in failed && failed.record.id, ROUND_ID)

  const retry = sys.ranking.refreshComparison()
  sys.take().succeed(comparison())
  await retry
  const ready = sys.ranking.getSnapshot().comparison
  assert.equal(ready.status, 'ready')
  assert.equal('downloadTarget' in ready && ready.downloadTarget, 75)
  assert.deepEqual([0, 49, 50, 74, 75, 89, 90, 100].map(nextDownloadTarget), [50, 50, 75, 75, 90, 90, null, null])
  assert.equal(sys.ranking.getSnapshot().list.updatedAtMs, null)
})

it('首次收到服务时钟后更正本机时间窗口，旧对比回执失效', async () => {
  const newerId = `B${ROUND_ID.slice(1)}`
  const newest = historyRecord({ id: newerId, completedAt: NOW + 1_000 })
  const sys = setupPage([historyRecord(), newest])
  const refresh = sys.ranking.refresh()
  const list = sys.take()
  const oldComparison = sys.take()
  list.succeed(page([], { asOfMs: NOW + 2_000 }), NOW + 2_000)
  await flushCalls()
  const current = sys.take()
  assert.deepEqual(current.request.input, { scoreReport: scoreReport(newest) })
  current.succeed(comparison({ asOfMs: NOW + 2_000 }), NOW + 2_000)
  await refresh
  oldComparison.disconnect()
  await flushCalls()
  const state = sys.ranking.getSnapshot().comparison
  assert.equal(state.status, 'ready')
  assert.equal('record' in state && state.record.id, newerId)
})

it('历史读取失败和无可比成绩各自展示，无需打断公开列表', async () => {
  let failed = true
  const sys = setupPage([], {
    history: { list: () => failed ? { status: 'read-failed' } : { status: 'ready', value: [historyRecord({ methodId: undefined })] } },
  })
  const refresh = sys.ranking.refresh()
  sys.take().succeed(page([item()]))
  await refresh
  assert.equal(sys.ranking.getSnapshot().comparison.status, 'history-failed')
  failed = false
  await sys.ranking.refreshComparison()
  assert.equal(sys.ranking.getSnapshot().comparison.status, 'empty')
  assert.equal(sys.ranking.getSnapshot().list.items.length, 1)
  assert.equal(sys.pending(), 0)
})

it('加载更多去重并移除服务端返回的撤回项，保留首次更新时间', async () => {
  const sys = setupPage()
  const first = sys.ranking.refreshList()
  sys.take().succeed(page([item(), item(SECOND_ID, NOW - 800)], { nextCursor: 'earlier' }))
  await first
  sys.setNow(NOW + 100)
  const more = sys.ranking.loadMore()
  const call = sys.take()
  assert.deepEqual(call.request.input, { cursor: 'earlier', checkRecordIds: [RECORD_ID, SECOND_ID] })
  call.succeed(page([item(SECOND_ID, NOW - 800), item(THIRD_ID, NOW - 1_000)], {
    asOfMs: NOW + 100,
    unavailableRecordIds: [RECORD_ID],
  }))
  await more
  const { list } = sys.ranking.getSnapshot()
  assert.deepEqual(list.items.map(item => item.recordId), [SECOND_ID, THIRD_ID])
  assert.equal(list.updatedAtMs, NOW)
  assert.equal(list.nextCursor, null)
})

it('已加载超过 100 条时分批复核完整缓存', async () => {
  const sys = setupPage()
  const items = Array.from({ length: 101 }, (_, i) => item(i.toString(16).padStart(64, '0'), NOW - i - 1))
  const first = sys.ranking.refreshList()
  sys.take().succeed(page(items.slice(0, 20), { nextCursor: 'cursor-20' }))
  await first
  for (let start = 20; start < items.length; start += 20) {
    const more = sys.ranking.loadMore()
    sys.take().succeed(page(items.slice(start, start + 20), { nextCursor: `cursor-${start + 20}` }))
    await more
  }

  const more = sys.ranking.loadMore()
  const primary = sys.take()
  const supplemental = sys.take()
  const lastId = items[100].recordId
  assert.deepEqual(primary.request.input, { cursor: 'cursor-120', checkRecordIds: items.slice(0, 100).map(item => item.recordId) })
  assert.deepEqual(supplemental.request.input, { cursor: 'cursor-120', limit: 1, checkRecordIds: [lastId] })
  primary.succeed(page([]))
  supplemental.succeed(page([], { unavailableRecordIds: [lastId] }))
  await more
  assert.equal(sys.ranking.getSnapshot().list.items.length, 100)
  assert.equal(sys.ranking.getSnapshot().list.items.some(item => item.recordId === lastId), false)
})

it('游标失效从首屏恢复，恢复完成前保留上次缓存', async () => {
  const sys = setupPage()
  const first = sys.ranking.refreshList()
  sys.take().succeed(page([item()], { nextCursor: 'expired' }))
  await first
  const more = sys.ranking.loadMore()
  sys.take().fail('CURSOR_INVALID')
  await flushCalls()
  assert.equal(sys.ranking.getSnapshot().list.items.length, 1)
  assert.equal(sys.ranking.getSnapshot().list.activity, 'refresh')
  const recovery = sys.take()
  assert.deepEqual(recovery.request.input, {})
  sys.setNow(NOW + 100)
  recovery.succeed(page([item(SECOND_ID)], { asOfMs: NOW + 100 }))
  await more
  assert.deepEqual(sys.ranking.getSnapshot().list.items.map(item => item.recordId), [SECOND_ID])
  assert.equal(sys.ranking.getSnapshot().list.updatedAtMs, NOW + 100)
})

it('离线刷新按已知服务时钟移除到期项并保留上次有效数据和更新时间', async () => {
  const sys = setupPage()
  const finishedAtMs = NOW - RANKING_WINDOW_MS + 100
  const first = sys.ranking.refreshList()
  sys.take().succeed(page([item(), item(SECOND_ID, finishedAtMs)]), NOW + 50)
  await first
  assert.equal(sys.client.getClockOffsetMs(), 50)
  const offline = sys.ranking.refreshList()
  sys.setNow(NOW + 50)
  sys.take().disconnect()
  await offline
  const { list } = sys.ranking.getSnapshot()
  assert.deepEqual(list.items.map(item => item.recordId), [RECORD_ID])
  assert.equal(list.updatedAtMs, NOW)
  assert.equal(list.failure?.kind, 'transport')
})

it('换轮和重新刷新后，较早返回的数据不覆盖当前状态', async () => {
  const sys = setupPage([historyRecord()])
  const older = sys.ranking.refresh()
  const olderList = sys.take()
  const olderCompare = sys.take()
  const newerId = `B${ROUND_ID.slice(1)}`
  sys.setRecords([historyRecord({ id: newerId, completedAt: NOW - 1 })])
  const newer = sys.ranking.refresh()
  sys.take().succeed(page([item(SECOND_ID)]))
  sys.take().succeed(comparison())
  await newer
  olderList.succeed(page([item()]))
  olderCompare.fail('RATE_LIMITED', true)
  await older
  const state = sys.ranking.getSnapshot()
  assert.deepEqual(state.list.items.map(item => item.recordId), [SECOND_ID])
  assert.equal(state.comparison.status, 'ready')
  assert.equal('record' in state.comparison && state.comparison.record.id, newerId)
})

it('收到确认撤回后当前缓存立即移除，旧分页和旧回执无权恢复', async () => {
  const sys = setupPage()
  const first = sys.ranking.refreshList()
  sys.take().succeed(page([item()], { nextCursor: 'before-withdrawal' }))
  await first
  const more = sys.ranking.loadMore()
  const late = sys.take()
  const expiresAtMs = item().expiresAtMs
  sys.ranking.applyPublicationStatus({ state: 'withdrawn', recordId: RECORD_ID, revision: 2, expiresAtMs })
  sys.ranking.applyPublicationStatus({ state: 'published', recordId: RECORD_ID, revision: 1, expiresAtMs })
  assert.deepEqual(sys.ranking.getSnapshot().list.items, [])
  late.succeed(page([item(), item(SECOND_ID)]))
  await more
  assert.deepEqual(sys.ranking.getSnapshot().list.items.map(item => item.recordId), [SECOND_ID])
  sys.ranking.applyPublicationStatus({ state: 'published', recordId: RECORD_ID, revision: 3, expiresAtMs })
  const fresh = sys.ranking.refreshList()
  sys.take().succeed(page([item()]))
  await fresh
  sys.ranking.applyPublicationStatus({ state: 'withdrawn', recordId: RECORD_ID, revision: 2, expiresAtMs })
  assert.deepEqual(sys.ranking.getSnapshot().list.items.map(item => item.recordId), [RECORD_ID])
})

it('会话切换时隐藏原账号的本人标记，丢弃未完成的旧会话页', async () => {
  let token: string | undefined = TOKEN
  const sys = setupPage([], { readSessionToken: () => token })
  const first = sys.ranking.refreshList()
  sys.take().succeed(page([{ ...item(), mine: true }], { nextCursor: 'owner-cursor' }))
  await first
  const more = sys.ranking.loadMore()
  const oldSession = sys.take()
  token = undefined
  assert.equal(sys.ranking.getSnapshot().list.items[0].mine, undefined)
  assert.equal(sys.ranking.getSnapshot().list.nextCursor, null)
  oldSession.succeed(page([{ ...item(SECOND_ID), mine: true }]))
  await more
  assert.equal(sys.ranking.getSnapshot().list.items.length, 1)
  const guest = sys.ranking.refreshList()
  const call = sys.take()
  assert.deepEqual(call.request, { v: 1, op: 'ranking.list', input: {} })
  call.succeed(page([item()]))
  await guest
  assert.equal(sys.ranking.getSnapshot().list.items[0].mine, undefined)
})

it('订阅中的公开项与对比到期时一起消失', async () => {
  let onExpiry: (() => void) | undefined
  let delayMs = 0
  const finishedAtMs = NOW - RANKING_WINDOW_MS + 25
  const sys = setupPage([historyRecord({ completedAt: finishedAtMs })], {
    schedule: (delay, callback) => {
      delayMs = delay
      onExpiry = callback
      return () => {
        onExpiry = undefined
      }
    },
  })
  const snapshots: RankingPageSnapshot[] = []
  const unsubscribe = sys.ranking.subscribe(state => snapshots.push(state))
  const first = sys.ranking.refresh()
  sys.take().succeed(page([item(RECORD_ID, finishedAtMs)]))
  sys.take().succeed(comparison())
  await first
  assert.equal(delayMs, 25)
  sys.setNow(NOW + 25)
  assert.ok(onExpiry)
  onExpiry()
  assert.deepEqual(snapshots.at(-1)?.list.items, [])
  assert.equal(snapshots.at(-1)?.comparison.status, 'empty')
  unsubscribe()
  assert.equal(onExpiry, undefined)
})

it('结果对比只查询当前成功轮次，独立于本机历史和会话', async () => {
  const { client, pending, take } = setupClient()
  let record = historyRecord()
  const runtime = createRankingRuntime({
    client,
    catalog,
    history: { list: () => ({ status: 'read-failed' }) },
    readSessionToken: () => TOKEN,
  })
  const result = runtime.createResultState(() => record)

  const request = result.refreshComparison()
  const first = take()
  assert.equal(first.request.op, 'ranking.compare')
  assert.equal(first.request.sessionToken, undefined)
  assert.equal(toResultComparison(result.getSnapshot().comparison, ROUND_ID)?.status, 'loading')

  record = historyRecord({ id: 'AQECAwQFBgcICQoLDA0ODw' })
  const next = result.refreshComparison()
  take().fail('UNAVAILABLE', true)
  await next
  first.succeed(comparison())
  await request
  assert.equal(toResultComparison(result.getSnapshot().comparison, ROUND_ID), undefined)
  assert.deepEqual(toResultComparison(result.getSnapshot().comparison, record.id), { status: 'failed', canRetry: true })

  const retry = result.refreshComparison()
  take().succeed(comparison({
    sampleCount: 19,
    downloadPercentile: null,
    uploadPercentile: null,
  }))
  await retry
  assert.deepEqual(toResultComparison(result.getSnapshot().comparison, record.id), {
    status: 'insufficient',
    sampleCount: 19,
    queriedAt: NOW,
  })

  const refreshed = result.refreshComparison()
  take().succeed(comparison())
  await refreshed
  assert.deepEqual(toResultComparison(result.getSnapshot().comparison, record.id), {
    status: 'ready',
    sampleCount: 20,
    queriedAt: NOW,
    downloadPercentile: 70,
    uploadPercentile: 50,
  })
  assert.equal(pending(), 0)
  assert.equal(runtime.page.getSnapshot().comparison.status, 'idle')
})

it('缺少已签收的登记时保留本机成绩，满 168 小时退出对比', async () => {
  const { client, setNow, pending, take } = setupClient()
  const record = historyRecord()
  const history = { list: () => ({ status: 'ready' as const, value: [record] }) }
  const runtime = createRankingRuntime({ client, history, catalog: rankingScoreCatalog })
  const result = runtime.createResultState(() => record)
  await result.refreshComparison()
  assert.equal(result.getSnapshot().comparison.status, 'empty')
  assert.equal(runtime.resultEligibility(record), 'unavailable')
  assert.equal(runtime.page.getWithdrawalSession(item()), undefined)
  assert.equal(pending(), 0)

  registerRankingScoreCatalog({
    getCombination(pair) {
      const combination = catalog.getCombination(pair)
      return combination && { ...combination, nodeLabel: '测试登记节点' }
    },
  })
  const lookup = result.refreshComparison()
  take().succeed(comparison())
  await lookup
  assert.equal(runtime.resultEligibility(record), 'eligible')
  setNow(record.completedAt + RANKING_WINDOW_MS)
  assert.equal(result.getSnapshot().comparison.status, 'empty')
  assert.equal(runtime.resultEligibility(record), 'expired')
})

it('撤回入口只使用当前会话列表中的本人记录版本', async () => {
  let token: string | undefined = TOKEN
  const { ranking, setNow, take } = setupPage([], { readSessionToken: () => token, includeMineRevision: true })
  const owned = { ...item(), mine: true, mineRevision: 3 } as const
  const refresh = ranking.refreshList()
  const first = take()
  assert.deepEqual(first.request.input, { includeMineRevision: true })
  first.succeed(page([owned, item(SECOND_ID)]))
  await refresh
  assert.equal(ranking.getWithdrawalSession(owned), TOKEN)
  assert.equal(ranking.getWithdrawalSession({ ...owned, mineRevision: 1 }), undefined)
  assert.equal(ranking.getWithdrawalSession(item(SECOND_ID)), undefined)

  token = 'new-token'
  assert.equal(ranking.getWithdrawalSession(owned), undefined)
  const [old] = ranking.getSnapshot().list.items
  assert.equal(old.mine, undefined)
  assert.equal(old.mineRevision, undefined)

  const updated = { ...owned, mineRevision: 5 }
  const replaced = ranking.refreshList()
  take().succeed(page([updated]))
  await replaced
  assert.equal(ranking.getWithdrawalSession(owned), undefined)
  assert.equal(ranking.getWithdrawalSession(updated), token)
  setNow(owned.expiresAtMs)
  assert.equal(ranking.getWithdrawalSession(updated), undefined)
})

it('公开列表按查看者单位和日历边界格式化', () => {
  const time = (year: number, month: number, day: number) => new Date(year, month - 1, day, 8, 5).getTime()
  const viewingTime = time(2027, 1, 2)
  assert.equal(formatRankingTime(time(2027, 1, 2), viewingTime), '今天 08:05')
  assert.equal(formatRankingTime(time(2027, 1, 1), viewingTime), '昨天 08:05')
  assert.equal(formatRankingTime(time(2026, 12, 31), viewingTime), '2026 年 12 月 31 日 08:05')
  assert.equal(formatRankingTime(time(2027, 1, 1), time(2027, 1, 3)), '1 月 1 日 08:05')
  assert.equal(formatRankingMetrics(item(), 'Mbps').download.value, '42 Mbps')
  assert.equal(formatRankingMetrics(item(), 'MB/s').download.value, '5.25 MB/s')
  assert.equal(formatRankingMetrics(item(), 'MB/s').latency.value, '30 ms')
})
