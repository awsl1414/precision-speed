import type { BoardRequest, BoardResponse, PublicBoardConfig } from '../../src/features/ranking/anonymous-board.ts'
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAnonymousBoard } from '../../src/features/ranking/anonymous-board.ts'
import { composeAnonymousRankingPage } from '../../src/features/ranking/anonymous-ranking-page.ts'
import { boardCopy } from '../../src/features/ranking/state-copy.ts'
import { createHubTrustedAssembly, DEFAULT_HUB_CLOCK_SKEW_MS } from '../../src/platform/wechat/hub-trusted.ts'

const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const APP_ID = '00000000-0000-4000-8000-000000000001'
const WINDOW = 168 * 60 * 60 * 1000

/*
 * 夹具是真实抓包的那一帧：服务端 200、合法 envelope、空榜，`asOfMs` 由 Hub 在请求处理时生成。
 * 现场客户端时钟比该时间戳快 38 ms（收包时刻 1796559262868，asOfMs 1796558982051 之前的实测差值
 * 取 38 ms），旧默认 skew=0 让 `asOfMs < earliest` 恒真，因此排行永久判 `protocol`。
 */
const FIELD_ASOF_MS = 1_796_558_982_051
const FIELD_CLOCK_AHEAD_MS = 38
const FIELD_BODY = '{"asOfMs":1796558982051,"items":[],"nextCursor":null}'
const FIELD_HEADERS = [
  ['content-type', 'application/json'],
  ['cache-control', 'no-store'],
  ['x-request-id', '787b13dc-1a2b-4c3d-8e9f-0a1b2c3d4e5f'],
] as const

function envelope(asOfMs: number): string {
  return JSON.stringify({ asOfMs, items: [], nextCursor: null })
}

function harness({ startAt, skew }: { readonly startAt: number, readonly skew: number }) {
  let now = startAt
  const timers = new Set<{ at: number, callback: () => void }>()
  const requests: { readonly request: BoardRequest, send: (bodyText: string) => void }[] = []
  const config: PublicBoardConfig = { origin: ORIGIN, app: APP, maxClockSkewMs: skew, limit: 20 }
  const board = createAnonymousBoard({
    config,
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
    transport: (request) => {
      const { promise, resolve } = Promise.withResolvers<BoardResponse>()
      requests.push({
        request,
        send: bodyText => resolve({
          status: 200,
          headers: FIELD_HEADERS,
          bodyText,
          source: { request, finalUrl: request.url },
        }),
      })
      return { result: promise, cancel: () => {} }
    },
  })
  return {
    board,
    requests,
    /** 把时钟推到指定时刻，模拟请求发出与收包之间的真实间隔。 */
    advanceTo(to: number) {
      now = to
      for (const timer of timers) {
        if (timer.at <= now) {
          timers.delete(timer)
          timer.callback()
        }
      }
    },
    deliver(bodyText = FIELD_BODY) {
      requests.at(-1)!.send(bodyText)
    },
  }
}

function fakeRequest(): WechatRequest {
  // 只满足装配签名；这些用例从不发宿主请求，调用即为缺陷，因此直接抛出。
  return () => {
    throw new Error('装配用例不应发请求')
  }
}

function assemble(patch: Record<string, unknown> = {}) {
  return createHubTrustedAssembly(
    { trusted: true, origin: ORIGIN, app: APP, environment: 'fixture-deploy', appId: APP_ID, ...patch },
    { request: fakeRequest() },
  )
}

test('未配置 CLOCK_SKEW_MS 时装配注入非零默认，显式 0 仍按配置生效', () => {
  const unset = assemble()
  assert.ok(unset)
  assert.equal(unset.ranking.maxClockSkewMs, DEFAULT_HUB_CLOCK_SKEW_MS)
  // 默认值必须落在「往返加处理」的真实量级，且远小于 60 秒上限，否则等同放宽判据。
  assert.ok(DEFAULT_HUB_CLOCK_SKEW_MS >= 3000 && DEFAULT_HUB_CLOCK_SKEW_MS <= 5000, String(DEFAULT_HUB_CLOCK_SKEW_MS))
  const explicit = assemble({ maxClockSkewMs: '0' })
  assert.ok(explicit)
  assert.equal(explicit.ranking.maxClockSkewMs, 0)
  const tight = assemble({ maxClockSkewMs: '1500' })
  assert.ok(tight)
  assert.equal(tight.ranking.maxClockSkewMs, 1500)
})

test('真实现场回归：时钟快 38 ms 时合法 200 空榜走 empty，不再因 skew=0 判 protocol', async () => {
  // 容差取自装配（即环境变量的解析结果），而不是测试里写死的常量：这样修默认值回退成 0 会直接
  // 让本用例重演现场失败，而不是只靠上面那条只看数值的断言。
  const injected = assemble()
  assert.ok(injected)
  const h = harness({ startAt: FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS, skew: injected.ranking.maxClockSkewMs })
  const pending = h.board.refresh()
  h.deliver()
  await pending
  const snapshot = h.board.getSnapshot()
  assert.equal(snapshot.status, 'empty')
  assert.equal(snapshot.failure, null)
  assert.equal(snapshot.updatedAtMs, FIELD_ASOF_MS)
  assert.deepEqual(snapshot.items, [])
  const copy = boardCopy({ status: snapshot.status, activity: snapshot.activity, failure: snapshot.failure, failedAction: 'refresh', rows: 0, hasLocalRecord: true })
  assert.ok(copy.empty)
  assert.equal(copy.empty.title, '暂无公开成绩')
  assert.equal(copy.notice, null)

  // 同一份回执在显式 skew=0 下仍越界：修复点是默认容差，不是放宽判据本身。
  const strict = harness({ startAt: FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS, skew: assemble({ maxClockSkewMs: '0' })!.ranking.maxClockSkewMs })
  const strictPending = strict.board.refresh()
  strict.deliver()
  await strictPending
  assert.deepEqual(strict.board.getSnapshot().failure, { kind: 'protocol' })
})

test('asOfMs 低于请求发出时刻减容差、或低于已验水位，仍判 protocol', async () => {
  // 首屏下界：发出时刻减默认容差，再早 1 ms 即越界。
  const sentAt = FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS
  const past = harness({ startAt: sentAt, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  let pending = past.board.refresh()
  past.deliver(envelope(sentAt - DEFAULT_HUB_CLOCK_SKEW_MS - 1))
  await pending
  assert.deepEqual(past.board.getSnapshot().failure, { kind: 'protocol' })
  assert.equal(past.board.getSnapshot().items.length, 0)

  // 水位下界：换成已知最新 `asOfMs` 之后，回退中央水位即使仍在容差内也失败。
  const water = harness({ startAt: sentAt, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  pending = water.board.refresh()
  water.deliver()
  await pending
  assert.equal(water.board.getSnapshot().updatedAtMs, FIELD_ASOF_MS)
  water.advanceTo(sentAt + 200)
  pending = water.board.refresh()
  water.deliver(envelope(FIELD_ASOF_MS - 1))
  await pending
  assert.deepEqual(water.board.getSnapshot().failure, { kind: 'protocol' })
})

test('asOfMs 超出收包时刻加容差仍判 protocol，超前 1 ms 即拒收', async () => {
  const sentAt = FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS
  const h = harness({ startAt: sentAt, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  const pending = h.board.refresh()
  h.deliver(envelope(sentAt + DEFAULT_HUB_CLOCK_SKEW_MS + 1))
  await pending
  assert.equal(h.board.getSnapshot().status, 'failed')
  assert.deepEqual(h.board.getSnapshot().failure, { kind: 'protocol' })

  // 上界等号成立：恰好收包时刻加容差的水位仍被接受。
  const edge = harness({ startAt: sentAt, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  const edgePending = edge.board.refresh()
  edge.deliver(envelope(sentAt + DEFAULT_HUB_CLOCK_SKEW_MS))
  await edgePending
  assert.equal(edge.board.getSnapshot().status, 'empty')
  assert.equal(edge.board.getSnapshot().failure, null)
})

test('条目过期判据仍在：到期时刻等于 asOfMs 的行整页拒收', async () => {
  const completedAtMs = FIELD_ASOF_MS - 1000
  const item = {
    publicationId: 'd0000000-0000-4000-8000-000000000001',
    methodId: 'fixture-method-a',
    completedAtMs,
    downloadBps: 10_000_000,
    uploadBps: 4_000_000,
    latencyMs: 28,
    publishedAtMs: FIELD_ASOF_MS - 500,
    expiresAtMs: FIELD_ASOF_MS,
    source: 'userShare',
  }
  const h = harness({ startAt: FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  const pending = h.board.refresh()
  h.deliver(JSON.stringify({ asOfMs: FIELD_ASOF_MS, items: [{ ...item, expiresAtMs: completedAtMs + WINDOW }], nextCursor: null }))
  await pending
  // 迟到但未到期的行照常接受（窗口 168 小时），此处用于确认夹具自身合法。
  assert.equal(h.board.getSnapshot().items.length, 1)

  const expired = harness({ startAt: FIELD_ASOF_MS + FIELD_CLOCK_AHEAD_MS, skew: DEFAULT_HUB_CLOCK_SKEW_MS })
  const expiredPending = expired.board.refresh()
  expired.deliver(JSON.stringify({ asOfMs: FIELD_ASOF_MS, items: [item], nextCursor: null }))
  await expiredPending
  assert.deepEqual(expired.board.getSnapshot().failure, { kind: 'protocol' })
})

test('门控关闭仍是 unconfigured：显示「公开榜单暂不可用」而不是加载失败', () => {
  const page = composeAnonymousRankingPage({
    origin: ORIGIN,
    app: APP,
    clock: { nowMs: () => FIELD_ASOF_MS, schedule: () => () => {} },
    readHistory: () => ({ status: 'ready', value: [] }),
  })
  const state = page.getSnapshot()
  assert.equal(state.board.status, 'unconfigured')
  assert.equal(state.board.failure, null)
  const copy = boardCopy({ status: state.board.status, activity: state.board.activity, failure: state.board.failure, failedAction: 'refresh', rows: 0, hasLocalRecord: false })
  assert.equal(copy.notice?.title, '公开榜单暂不可用')
  assert.notEqual(copy.notice?.title, '近期测速记录加载失败')
  assert.equal(copy.empty, null)
})
