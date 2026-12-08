import type { BoardRequest, BoardResponse, PublicBoardConfig } from '../../src/features/ranking/anonymous-board.ts'
import assert from 'node:assert/strict'

import { test as it } from 'node:test'
import { createAnonymousBoard } from '../../src/features/ranking/anonymous-board.ts'

const NOW = 1796083200000
const WINDOW = 604_800_000
const ORIGIN = 'https://hub.example.invalid'
const config = { origin: ORIGIN, app: 'ps-a', maxClockSkewMs: 0, limit: 2 }
const url = `${ORIGIN}/api/v1/apps/ps-a/precision-speed/leaderboard?limit=2`
const headers = [
  ['Content-Type', 'application/json; charset=utf-8'],
  ['Cache-Control', 'no-store'],
  ['x-request-id', 'synthetic-1'],
] as const

function publicItem(id = '1', completedAtMs = NOW - 1000, extra: { downloadBps?: number, uploadBps?: number } = {}) {
  return {
    publicationId: `d0000000-0000-4000-8000-00000000000${id}`,
    methodId: 'fixture-method-a',
    completedAtMs,
    downloadBps: 10_000_000,
    uploadBps: 4_000_000,
    latencyMs: 28,
    publishedAtMs: NOW - 500,
    expiresAtMs: completedAtMs + WINDOW,
    source: 'userShare',
    ...extra,
  }
}

function harness(override: PublicBoardConfig | null = config, enablePort = true) {
  let now = NOW
  const timers = new Set<{ at: number, callback: () => void }>()
  const requests: {
    request: BoardRequest
    cancellations: number
    reply: (bodyText: string, override?: Partial<BoardResponse>) => void
    reject: () => void
  }[] = []
  const board = createAnonymousBoard({
    config: override ?? undefined,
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
    transport: enablePort
      ? (request) => {
          const { promise, resolve, reject } = Promise.withResolvers<BoardResponse>()
          const entry = {
            request,
            cancellations: 0,
            reject: () => reject(new Error('private details must not reach UI')),
            reply: (bodyText: string, extra?: Partial<BoardResponse>) => resolve({
              status: 200,
              headers,
              bodyText,
              source: { request, finalUrl: request.url },
              ...extra,
            }),
          }
          requests.push(entry)
          return {
            result: promise,
            cancel: () => {
              entry.cancellations++
            },
          }
        }
      : undefined,
  })
  return {
    board,
    requests,
    advance(to: number, dispatchTimers = true) {
      now = to
      if (dispatchTimers) {
        for (const timer of timers) {
          if (timer.at <= now) {
            timers.delete(timer)
            timer.callback()
          }
        }
      }
    },
    page(items: unknown[] = [], nextCursor: string | null = null, asOfMs = now) {
      requests[requests.length - 1].reply(JSON.stringify({ items, nextCursor, asOfMs }))
    },
  }
}

it('F08 — 首屏和续页只发匿名 GET，接受有界公共扩展而不入状态', async () => {
  const h = harness()
  const { board, requests } = h
  assert.equal(board.getSnapshot().status, 'idle')
  const initial = board.refresh()
  assert.equal(board.refresh(), initial)
  assert.equal(board.loadMore(), initial)
  assert.equal(board.getSnapshot().status, 'loading')
  assert.deepEqual(requests[0].request, {
    url,
    method: 'GET',
    headers: { 'Accept': 'application/json', 'Cache-Control': 'no-store' },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    maxResponseBytes: 65536,
    timeoutMs: 31000,
  })
  const first = publicItem('2')
  requests[0].reply(JSON.stringify({ items: [{ ...first, badgesEnabled: true }], nextCursor: 'safe+/=&', asOfMs: NOW, schemaHint: 'v1' }))
  await initial
  assert.deepEqual(board.getSnapshot().items, [first])
  assert.equal(board.getSnapshot().canLoadMore, true)
  h.advance(NOW + 1)
  const more = board.loadMore()
  assert.equal(board.loadMore(), more)
  assert.deepEqual(requests[1].request, { ...requests[0].request, url: `${url}&cursor=safe%2B%2F%3D%26` })
  const second = publicItem('1')
  h.page([first, second])
  await more
  assert.deepEqual(board.getSnapshot().items, [first, second])
  assert.equal(board.getSnapshot().updatedAtMs, NOW)
  assert.equal(board.getSnapshot().canLoadMore, false)
  await board.loadMore()
  assert.equal(requests.length, 2)
})

it('无受信装配为未配置，不请求、不显示空榜、不回退', async () => {
  for (const [candidate, bound] of [
    [null, true],
    [config, false],
    ...[
      { origin: 'http://hub.example.invalid' },
      { origin: `${ORIGIN}/old` },
      { origin: 'https://other@hub.example.invalid' },
      { origin: `${ORIGIN}\n` },
      { origin: 'https://127.0.0.1' },
      { origin: `${ORIGIN}:65536` },
      { app: 'ps-a/../ps-b' },
      { app: 'ps-a\n' },
      { limit: 51 },
      { maxClockSkewMs: Number.NaN },
    ].map(part => [{ ...config, ...part }, true] as const),
  ] as const) {
    const { board, requests } = harness(candidate, bound)
    await board.refresh()
    await board.loadMore()
    assert.equal(board.getSnapshot().status, 'unconfigured')
    assert.equal(requests.length, 0)
  }
})

it('缺真实出处、串请求、3xx、非约定状态或回执头一律拒收', async () => {
  const body = JSON.stringify({ items: [publicItem()], asOfMs: NOW, nextCursor: null })
  const h = harness()
  const { board, requests } = h
  const variants = [
    () => ({ source: undefined }),
    () => ({ source: { request: requests.at(-1)!.request, finalUrl: url.replace('ps-a', 'ps-b') } }),
    () => ({ source: { request: requests[0].request, finalUrl: url } }),
    () => ({ status: 302, headers: [...headers, ['Location', url] as const] }),
    () => ({ status: 304 }),
    () => ({ status: 206 }),
    () => ({ status: 401 }),
    () => ({ status: 403 }),
    () => ({ status: 500 }),
    () => ({ headers: headers.slice(1) }),
    () => ({ headers: headers.slice(0, 2) }),
    () => ({ headers: [...headers, ['X-Request-Id', 'duplicate'] as const] }),
    () => ({ headers: [headers[0], ['Cache-Control', 'public'] as const, headers[2]] }),
    () => ({ headers: [headers[0], ['Cache-Control', 'ext="foo,no-store,bar"'] as const, headers[2]] }),
    () => ({ headers: [...headers, ['Set-Cookie', 'bad=1'] as const] }),
  ]
  for (const variant of variants) {
    const pending = board.refresh()
    requests.at(-1)!.reply(body, variant())
    await pending
    assert.equal(board.getSnapshot().status, 'failed')
    assert.deepEqual(board.getSnapshot().failure, { kind: 'protocol' })
  }
  assert.equal(requests.length, variants.length)
})

it('S04/S07 — 拒绝私有字段、错误类别、重复成员及超限体', async () => {
  const h = harness()
  const first = publicItem()
  const page = { items: [first], asOfMs: NOW, nextCursor: null }
  for (const body of [
    ...['mine', 'mineRevision', 'user_id', 'networkType', 'roundId', 'publicationRevision', 'comparisonKey', 'rawIp', 'deviceModel', 'resultId'].map(key =>
      JSON.stringify({ ...page, items: [{ ...first, [key]: false }] })),
    ...[{ owner: null }, { additional: { ip: 'ignored?' } }, { arbitrary: 'a'.repeat(257) }, { __proto__: null, constructor: false }, { $invalid: true }]
      .map(ext => JSON.stringify({ ...page, ...ext })),
    ...[{ source: 'userShared' }, { publicationId: first.publicationId.toUpperCase() }, { downloadBps: 0 }, { latencyMs: -1 }, { expiresAtMs: NOW }, { expiresAtMs: first.expiresAtMs + 1 }, { publishedAtMs: NOW + 1 }, { methodId: 'not a token' }]
      .map(ext => JSON.stringify({ ...page, items: [{ ...first, ...ext }] })),
    JSON.stringify({ ...page, items: [first, first, first] }),
    JSON.stringify({ ...page, nextCursor: 'x'.repeat(1025) }),
    JSON.stringify(page).replace('"source":', '"sourc\\u0065":"userShare","source":'),
    JSON.stringify(page).replace('"items":', '"items":[],"items":'),
    `{ "items": [], "nextCursor": null, "asOfMs": ${NOW}, "hint": "${'秒'.repeat(22000)}" }`,
    '{"items":',
  ]) {
    const pending = h.board.refresh()
    h.requests.at(-1)!.reply(body)
    await pending
    assert.equal(h.board.getSnapshot().status, 'failed', body.slice(0, 180))
    assert.deepEqual(h.board.getSnapshot().items, [])
  }
})

it('F08 — 首次失败、空成功、保留上次列表和清理等号到期', async () => {
  const { board, requests, page, advance } = harness()
  let pending = board.refresh()
  requests.at(-1)!.reject()
  await pending
  assert.deepEqual(board.getSnapshot().failure, { kind: 'network' })
  pending = board.refresh()
  page()
  await pending
  assert.equal(board.getSnapshot().status, 'empty')
  const expiring = publicItem('1', NOW - WINDOW + 3)
  pending = board.refresh()
  page([expiring], 'c1')
  await pending
  advance(NOW + 1)
  pending = board.refresh()
  requests.at(-1)!.reply(JSON.stringify({ code: 'service_unavailable', message: 'hidden', details: null }), { status: 503 })
  await pending
  assert.deepEqual(board.getSnapshot(), {
    status: 'stale',
    items: [expiring],
    activity: null,
    updatedAtMs: NOW,
    nextExpiryMs: NOW + 3,
    canLoadMore: false,
    failure: { kind: 'server', status: 503 },
  })
  await board.loadMore()
  assert.equal(requests.length, 4)
  advance(NOW + 3)
  assert.equal(board.getSnapshot().status, 'failed')
  assert.deepEqual(board.getSnapshot().items, [])
  advance(NOW + 2)
  assert.deepEqual(board.getSnapshot().failure, { kind: 'clock' })
  advance(NOW + 3)
  assert.deepEqual(board.getSnapshot().items, [])
})

it('成功列表全部到期不冒充远端空榜，保守偏差计入清除时点', async () => {
  const h = harness({ ...config, maxClockSkewMs: 10 })
  const pending = h.board.refresh()
  h.page([publicItem('1', NOW - WINDOW + 11)])
  await pending
  assert.equal(h.board.getSnapshot().nextExpiryMs, NOW + 1)
  h.advance(NOW + 1)
  assert.equal(h.board.getSnapshot().status, 'expired')
  assert.deepEqual(h.board.getSnapshot().items, [])
})

it('分页拒不前进的游标、跨页逆序及过时水位，游标失效可刷新', async () => {
  const h = harness()
  const first = publicItem('2')
  let pending = h.board.refresh()
  h.page([first], 'c1')
  await pending
  h.advance(NOW + 1)
  for (const [items, next, timestamp] of [
    [[], 'c1', NOW + 1],
    [[publicItem('3')], 'c2', NOW + 1],
    [[], 'c2', NOW],
  ] as const) {
    pending = h.board.loadMore()
    h.page([...items], next, timestamp)
    await pending
    assert.deepEqual(h.board.getSnapshot().failure, { kind: 'protocol' })
    assert.deepEqual(h.board.getSnapshot().items, [first])
  }
  pending = h.board.loadMore()
  h.requests.at(-1)!.reply(JSON.stringify({ code: 'invalid_input', message: 'bad cursor', details: null }), { status: 422 })
  await pending
  assert.equal(h.board.getSnapshot().canLoadMore, false)
  pending = h.board.refresh()
  h.page()
  await pending
  assert.equal(h.board.getSnapshot().status, 'empty')
})

it('按下行速率倒序校验同页与跨页顺序，上行高但下行低仍排后', async () => {
  const h = harness()
  // 下行高但上行低：只有下行参与排序，因此它必须排前面。
  const faster = publicItem('5', NOW - 2000, { downloadBps: 80_000_000, uploadBps: 1_000_000 })
  const slower = publicItem('6', NOW - 1000, { downloadBps: 8_000_000, uploadBps: 90_000_000 })
  let pending = h.board.refresh()
  h.page([faster, slower])
  await pending
  assert.deepEqual(h.board.getSnapshot().items, [faster, slower])

  pending = h.board.refresh()
  h.page([slower, faster])
  await pending
  assert.deepEqual(h.board.getSnapshot().failure, { kind: 'protocol' })

  // 下行相同时按完成时间倒序。
  const later = publicItem('7', NOW - 1000, { downloadBps: 12_000_000 })
  const earlier = publicItem('8', NOW - 3000, { downloadBps: 12_000_000 })
  pending = h.board.refresh()
  h.page([later, earlier])
  await pending
  assert.deepEqual(h.board.getSnapshot().items, [later, earlier])

  pending = h.board.refresh()
  h.page([earlier, later])
  await pending
  assert.deepEqual(h.board.getSnapshot().failure, { kind: 'protocol' })

  // 跨页边界：上一页尾项下行低于下一页首项即违约。
  pending = h.board.refresh()
  h.page([slower], 'c1')
  await pending
  h.advance(NOW + 1)
  pending = h.board.loadMore()
  h.page([faster], 'c2', NOW + 1)
  await pending
  assert.deepEqual(h.board.getSnapshot().failure, { kind: 'protocol' })
})

it('新刷新取代分页；取消完成不等待端口，晚到失败和成功都被忽略', async () => {
  const { board, requests, page } = harness()
  let pending = board.refresh()
  page([publicItem()], 'opaque')
  await pending
  const older = board.loadMore()
  pending = board.refresh()
  await older
  assert.equal(requests[1].cancellations, 1)
  requests[1].reject()
  board.cancel()
  board.cancel()
  await pending
  assert.equal(requests[2].cancellations, 1)
  const reopen = board.refresh()
  const current = publicItem('3')
  page([current])
  await reopen
  requests[2].reply(JSON.stringify({ items: [], nextCursor: null, asOfMs: NOW }))
  await Promise.resolve()
  assert.deepEqual(board.getSnapshot().items, [current])
  assert.equal(board.getSnapshot().failure, null)
})

it('超时与 429 没有自动重发；计时器未运行也拒绝截止等号回执', async () => {
  for (const schedule of [true, false]) {
    const { board, requests, advance, page } = harness()
    const pending = board.refresh()
    advance(NOW + 31000, schedule)
    page([publicItem()])
    await pending
    assert.deepEqual(board.getSnapshot().failure, { kind: 'timeout' })
    assert.equal(requests[0].cancellations, 1)
    assert.equal(requests.length, 1)
  }
  const { board, requests, advance, page } = harness()
  const error = JSON.stringify({ code: 'too_many_requests', message: 'rate limit', details: null })
  let pending = board.refresh()
  requests[0].reply(error, { status: 429 })
  await pending
  assert.deepEqual(board.getSnapshot().failure, { kind: 'protocol' })
  pending = board.refresh()
  requests[1].reply(error, { status: 429, headers: [...headers, ['Retry-After', '2']] })
  await pending
  assert.deepEqual(board.getSnapshot().failure, { kind: 'rate-limited', retryAtMs: NOW + 2000 })
  advance(NOW + 1999)
  await board.refresh()
  advance(NOW + 2000)
  assert.equal(requests.length, 2)
  pending = board.refresh()
  page()
  await pending
  assert.equal(board.getSnapshot().status, 'empty')
})

it('畸形、回拨、未来或回退的时钟或水位不能刷新可信窗口', async () => {
  const { board, requests, advance, page } = harness({ ...config, maxClockSkewMs: 50 })
  advance(Number.NaN)
  await board.refresh()
  assert.equal(requests.length, 0)
  assert.deepEqual(board.getSnapshot().failure, { kind: 'clock' })
  advance(NOW)
  let pending = board.refresh()
  page([publicItem()], null, NOW + 50)
  await pending
  assert.equal(board.getSnapshot().status, 'ready')
  for (const water of [NOW + 49, NOW + 51]) {
    pending = board.refresh()
    page([], null, water)
    await pending
    assert.equal(board.getSnapshot().status, 'stale')
  }
  pending = board.refresh()
  advance(NOW - 1)
  page([publicItem()])
  await pending
  assert.equal(requests.at(-1)!.cancellations, 1)
  assert.equal(board.getSnapshot().status, 'failed')
  assert.deepEqual(board.getSnapshot().failure, { kind: 'clock' })
})
