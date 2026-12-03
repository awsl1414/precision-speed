/* eslint-disable test/no-import-node-test -- 与本目录共用 Node 的离线测试入口。 */
import type { TestOptions } from 'node:test'
import type { SpeedHistoryRecord } from '../../src/features/history/index.ts'
import type { BoardRequest, BoardResponse } from '../../src/features/ranking/anonymous-board.ts'
import type { ComparisonEvidence, ComparisonRequest, ComparisonSummary } from '../../src/features/ranking/anonymous-comparison.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { test } from 'node:test'
import { BOARD_WINDOW_MS } from '../../src/features/ranking/anonymous-board-wire.ts'
import { composeAnonymousRankingPage } from '../../src/features/ranking/anonymous-ranking-page.ts'

const ORIGIN = 'https://hub.example.invalid'
const headers = [['content-type', 'application/json'], ['cache-control', 'no-store'], ['x-request-id', 'fixture']] as const

/*
 * 夹具是外部对账产物，缺失属于环境条件而非代码缺陷。因此不在模块顶层断言：一条顶层断言会让
 * 整个文件在加载阶段失败，`node --test` 只记一条文件级失败，本文件 5 条用例既不执行也不计入
 * 汇总数字。改为缺夹具时以 skip 注册（打印原因）并保留全部用例；夹具存在时照旧解析并核对哈希，
 * 哈希不符仍是硬失败。
 */
interface ScoreFixture {
  clockMs: number
  apps: { a: { key: string } }
  score: { roundId: string, summary: ComparisonSummary, compare: { expected: Record<string, number> } }
}

const fixturePath = process.env.PS_SCORE_FIXTURE
const missingFixture = fixturePath ? undefined : '需要 PS_SCORE_FIXTURE 指向已对账冻结夹具'
const skipNeedsFixture: TestOptions = missingFixture ? { skip: missingFixture } : {}

let fixture: ScoreFixture
let NOW: number
let summary: ComparisonSummary
let roundId: string
let BOARD: string
let RECORD: SpeedHistoryRecord

function loadFixture() {
  const bytes = readFileSync(fixturePath!)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '056e45b9bf21eeffe63edbfe812ce5893942850945821bc16d31ee3a29cc609b')
  fixture = JSON.parse(bytes.toString('utf8'))
  NOW = fixture.clockMs
  const score = fixture.score
  summary = score.summary
  roundId = score.roundId
  BOARD = `${ORIGIN}/api/v1/apps/${fixture.apps.a.key}/precision-speed/leaderboard`
  RECORD = { id: roundId, channelId: summary.nodeId, completedAt: summary.completedAtMs, networkType: 'wifi', latencyMs: 28, downloadMbps: 10, uploadMbps: 4 }
}

if (fixturePath) {
  loadFixture()
}

function harness({ ports = true, onlyComparison = false, origin = ORIGIN }: { ports?: boolean, onlyComparison?: boolean, origin?: string } = {}) {
  let now = NOW
  let evidence: ComparisonEvidence | undefined = { summary, attribution: { status: 'not-saved' } }
  let records: readonly SpeedHistoryRecord[] = [RECORD]
  const calls: { request: BoardRequest | ComparisonRequest, reply: (body: unknown, other?: Partial<BoardResponse>) => void, cancellations: number }[] = []
  const timers = new Set<{ at: number, callback: () => void }>()
  function transport(request: BoardRequest | ComparisonRequest) {
    const { promise, resolve } = Promise.withResolvers<BoardResponse>()
    const entry = {
      request,
      cancellations: 0,
      reply: (body: unknown, other?: Partial<BoardResponse>) => resolve({ status: 200, headers, bodyText: JSON.stringify(body), source: { request, finalUrl: request.url }, ...other }),
    }
    calls.push(entry)
    return {
      result: promise,
      cancel: () => { entry.cancellations++ },
    }
  }
  const page = composeAnonymousRankingPage({
    origin,
    app: fixture.apps.a.key,
    clock: {
      nowMs: () => now,
      schedule(delay, callback) {
        const timer = { at: now + delay, callback }
        timers.add(timer)
        return () => {
          timers.delete(timer)
        }
      },
    },
    readHistory: () => ({ status: 'ready', value: records }),
    trusted: ports
      ? { maxClockSkewMs: 0, board: onlyComparison ? undefined : transport, comparison: { transport, readEvidence: () => evidence } }
      : undefined,
  })
  const states: ReturnType<typeof page.getSnapshot>[] = []
  page.show(state => states.push(state))
  return {
    ...page,
    calls,
    states,
    setEvidence: (value?: ComparisonEvidence) => { evidence = value },
    setRecords: (value: readonly SpeedHistoryRecord[]) => { records = value },
    pendingTimers: () => timers.size,
    boardReply(items: unknown[] = [], nextCursor: string | null = null) {
      calls.at(-1)?.reply({ items, nextCursor, asOfMs: now })
    },
    comparisonReply(expected: Record<string, number | null> = fixture.score.compare.expected) {
      calls.at(-1)?.reply({ asOfMs: now, ...expected })
    },
    advance(to: number) {
      now = to
      for (const timer of timers) {
        if (timer.at <= now) {
          timers.delete(timer)
          timer.callback()
        }
      }
    },
  }
}

function item(id: string, completedAtMs: number) {
  return {
    publicationId: `d0000000-0000-4000-8000-00000000000${id}`,
    methodId: summary.methodId,
    completedAtMs,
    downloadBps: summary.downloadBps,
    uploadBps: summary.uploadBps,
    latencyMs: summary.latencyMs,
    expiresAtMs: completedAtMs + BOARD_WINDOW_MS,
    publishedAtMs: NOW - 1,
    source: 'userShare',
  }
}

async function settle() {
  await Promise.resolve()
  await Promise.resolve()
}

test('F08 — 页面入场、分页、上次查询、到期与明确重试，均不会启动比较', skipNeedsFixture, async () => {
  const h = harness()
  assert.deepEqual(h.calls.map(call => call.request.url), [`${BOARD}?limit=20`])
  const first = item('1', NOW - BOARD_WINDOW_MS + 100)
  const second = item('2', first.completedAtMs - 20)
  h.boardReply([first], 'older+/=')
  await settle()
  const more = h.load('more')
  assert.equal(h.calls.at(-1)?.request.url, `${BOARD}?limit=20&cursor=older%2B%2F%3D`)
  h.boardReply([first, second])
  await more
  assert.deepEqual(h.getSnapshot().board.items, [first, second])
  const refresh = h.load('refresh')
  h.calls.at(-1)?.reply({ code: 'service_unavailable', message: 'fixture', details: null }, { status: 503 })
  await refresh
  assert.equal(h.getSnapshot().board.status, 'stale')
  assert.equal(h.getSnapshot().board.updatedAtMs, NOW)
  h.advance(NOW + 80)
  assert.deepEqual(h.states.at(-1)?.board.items, [first])
  h.advance(NOW + 100)
  assert.equal(h.states.at(-1)?.board.status, 'failed')
  assert.equal(h.states.at(-1)?.board.items.length, 0)
  const retry = h.load('refresh')
  h.boardReply()
  await retry
  assert.equal(h.states.at(-1)?.board.status, 'empty')
  assert.ok(h.calls.every(call => call.request.method === 'GET'))
  h.hide()
  assert.equal(h.pendingTimers(), 0)
})

test('S05 — 明示允许才发送；冻结摘要仅在 JSON，失败保留上次，19 条不造百分位', skipNeedsFixture, async () => {
  const h = harness({ onlyComparison: true })
  assert.equal(h.getSnapshot().board.status, 'unconfigured')
  await h.load('refresh')
  h.openComparison()
  assert.equal(h.getSnapshot().confirming, true)
  h.closeComparison()
  await h.confirmComparison()
  assert.equal(h.calls.length, 0)
  h.openComparison()
  const consent = h.confirmComparison()
  await h.confirmComparison()
  assert.equal(h.calls.length, 1)
  const { request } = h.calls[0]
  assert.equal(request.method, 'POST')
  assert.equal(request.url, `${BOARD}/comparisons`)
  assert.equal(request.credentials, 'omit')
  assert.deepEqual(request.headers, { 'Accept': 'application/json', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
  assert.deepEqual(JSON.parse(request.bodyText), { summary })
  h.comparisonReply()
  await consent
  assert.equal(h.getSnapshot().comparison.status, 'ready')
  assert.deepEqual(h.getSnapshot().comparison.result, { asOfMs: NOW, ...fixture.score.compare.expected })
  h.openComparison()
  const bad = h.confirmComparison()
  h.comparisonReply({ sampleCount: 19, downloadPercentile: 0, uploadPercentile: 0 })
  await bad
  assert.equal(h.getSnapshot().comparison.status, 'failed')
  assert.equal(h.getSnapshot().comparison.result?.downloadPercentile, 60)
  h.openComparison()
  const retry = h.confirmComparison()
  h.comparisonReply({ sampleCount: 19, downloadPercentile: null, uploadPercentile: null })
  await retry
  assert.equal(h.getSnapshot().comparison.status, 'insufficient')
  assert.equal(h.getSnapshot().comparison.result?.downloadPercentile, null)
  assert.equal(h.getSnapshot().comparison.reading?.downloadMbps, 10)
  h.openComparison()
  const allLower = h.confirmComparison()
  h.comparisonReply({ sampleCount: 20, downloadPercentile: 100, uploadPercentile: 0 })
  await allLower
  assert.equal(h.getSnapshot().comparison.result?.downloadPercentile, 100)
  h.hide()
})

test('S05 — 已确认私存只能用原用途键，未知、缺键、错作用域或到期不发送', skipNeedsFixture, async () => {
  const h = harness({ onlyComparison: true })
  for (const attribution of [
    { status: 'unknown' },
    { status: 'saved', retainedUntilMs: NOW + 100 },
    { status: 'saved', comparisonKey: 'fixture-only-key', retainedUntilMs: NOW },
  ] as const) {
    h.setEvidence({ summary, attribution })
    h.openComparison()
    await h.confirmComparison()
    assert.equal(h.getSnapshot().comparison.status, 'attribution')
  }
  assert.equal(h.calls.length, 0)
  h.setEvidence({ summary, attribution: { status: 'saved', comparisonKey: 'fixture-only-key', retainedUntilMs: NOW + 100 } })
  h.openComparison()
  const pending = h.confirmComparison()
  const { request } = h.calls[0]
  assert.equal(request.method, 'POST')
  assert.equal(request.url, `${BOARD}/comparisons`)
  assert.deepEqual(JSON.parse(request.bodyText), { summary, comparisonKey: 'fixture-only-key' })
  assert.doesNotMatch(JSON.stringify(h.getSnapshot()), /fixture-only-key/)
  h.advance(NOW + 100)
  h.comparisonReply()
  await pending
  assert.equal(h.getSnapshot().comparison.status, 'attribution')
  assert.equal(h.getSnapshot().comparison.result, null)
  assert.equal(h.calls[0].cancellations, 1)
  h.hide()
  const malformed = harness({ origin: `${ORIGIN}/another-app` })
  malformed.openComparison()
  await malformed.confirmComparison()
  assert.equal(malformed.calls.length, 0)
  malformed.hide()
})

test('F08 — 目标更换清除旧查询，旧确认不发送新目标，离页取消比较及分页', skipNeedsFixture, async () => {
  const h = harness()
  h.boardReply([item('1', NOW - 1000)], 'next')
  await settle()
  h.openComparison()
  h.setRecords([{ ...RECORD, id: 'alternate-local' }])
  await h.confirmComparison()
  assert.equal(h.calls.length, 1)
  h.openComparison()
  const changing = h.confirmComparison()
  h.setRecords([{ ...RECORD, id: 'newer-local' }])
  h.comparisonReply()
  await changing
  assert.equal(h.getSnapshot().comparison.result, null)
  const more = h.load('more')
  h.openComparison()
  const comparing = h.confirmComparison()
  const before = h.states.length
  h.hide()
  assert.equal(h.calls[2].cancellations, 1)
  assert.equal(h.calls[3].cancellations, 1)
  h.calls[2].reply({ items: [], nextCursor: null, asOfMs: NOW })
  h.comparisonReply()
  await Promise.all([more, comparing])
  assert.equal(h.states.length, before)
  assert.equal(h.pendingTimers(), 0)
})

test('固定发行组合保留本机旧成绩，但其节点和口径字段不能作为登记', skipNeedsFixture, async () => {
  const h = harness({ ports: false })
  h.setRecords([{ ...RECORD, nodeId: summary.nodeId, methodId: summary.methodId }])
  h.openComparison()
  await h.confirmComparison()
  await h.load('refresh')
  assert.equal(h.getSnapshot().board.status, 'unconfigured')
  assert.equal(h.getSnapshot().comparison.status, 'registration')
  assert.equal(h.getSnapshot().comparison.reading?.latencyMs, 28)
  assert.equal(h.calls.length, 0)
  h.advance(summary.completedAtMs + BOARD_WINDOW_MS)
  assert.equal(h.states.at(-1)?.comparison.status, 'no-record')
  h.hide()
})
