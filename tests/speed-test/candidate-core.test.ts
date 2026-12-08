import type { TestOptions } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { selectionDeadlineMs } from '../../src/features/speed-test/candidate-round-contract.ts'
import { matchesCandidateDomains, parseCandidateDtoV1 } from '../../src/platform/speed-test/candidate-dto-v1.ts'
import { createCandidateSourceV1 } from '../../src/platform/speed-test/candidate-source-v1.ts'

/*
 * 夹具是外部对账产物，缺失属于环境条件而非代码缺陷。因此不在模块顶层断言：一条顶层断言会让
 * 整个文件在加载阶段失败，`node --test` 只记一条文件级失败，本文件 13 条用例既不执行也不计入
 * 汇总数字。改为缺夹具时以 skip 注册（打印原因）并保留全部用例；夹具存在时照旧解析并核对哈希，
 * 哈希不符仍是硬失败。
 */
const fixturePath = process.env.PS_CANDIDATE_FIXTURE
const missingFixture = fixturePath
  ? undefined
  : '需要 PS_CANDIDATE_FIXTURE 指向已对账的 fixture-v1.json（sha256 056e45b9…）'
const skipNeedsFixture: TestOptions = missingFixture ? { skip: missingFixture } : {}

let fixture: any
let response: any
let completion: any
let station: any
let readRound: any
let snapshotVersion: any
let endpointFingerprint: any
let measurementRound: any
let identity: any
let downloadFact: any
let uploadFact: any

function loadFixture() {
  const bytes = readFileSync(fixturePath!)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '056e45b9bf21eeffe63edbfe812ce5893942850945821bc16d31ee3a29cc609b')
  fixture = JSON.parse(bytes.toString('utf8')).candidate
  response = fixture.response
  completion = fixture.completion
  station = response.candidates[0]
  readRound = { roundStartedMs: 100, measurementRound: completion.measurementRound }
  snapshotVersion = completion.snapshotVersion
  endpointFingerprint = completion.endpointFingerprint
  measurementRound = completion.measurementRound
  identity = { snapshotVersion, endpointFingerprint, measurementRound }
  downloadFact = { ...completion.download, ...identity, direction: 'download' }
  uploadFact = { ...completion.upload, ...identity, direction: 'upload' }
}

if (fixturePath) {
  loadFixture()
}

function body(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).buffer
}

function operation<T>(value: T) {
  return { result: Promise.resolve(value), cancel() {} }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let cancels = 0
  const result = new Promise<T>(done => resolve = done)
  return {
    result,
    resolve,
    cancel: () => {
      cancels++
    },
    cancels: () => cancels,
  }
}

function fakeClock() {
  let now = 100
  const timers = new Map<() => void, number>()
  return {
    now: () => now,
    schedule(delay: number, fn: () => void) {
      timers.set(fn, now + delay)
      return () => {
        timers.delete(fn)
      }
    },
    move(ms: number, fireTimers = true) {
      now += ms
      if (fireTimers) {
        for (const [fn, at] of timers) {
          if (now >= at) {
            timers.delete(fn)
            fn()
          }
        }
      }
    },
    pending: () => timers.size,
  }
}

function withStation(fields: Record<string, unknown>) {
  return { ...response, candidates: [{ ...station, ...fields }] }
}

function parse(value: unknown) {
  return parseCandidateDtoV1(body(value))
}

test('N01/N02: confirmed fields and additions; reject an entire structurally invalid batch', skipNeedsFixture, () => {
  assert.ok(parse({ ...withStation({ extra: true }), extra: true }))
  for (const bad of [
    { ...response, version: 2 },
    { ...response, version: '1' },
    { ...response, snapshotVersion: 'bad\n' },
    { ...response, asOfMs: response.expiresAtMs },
    { ...response, expiresAtMs: Number.MAX_SAFE_INTEGER + 1 },
    { ...response, candidates: [] },
    { ...response, candidates: [station, { ping_url: 'https://node-a.example.invalid' }] },
    { ...response, candidates: [station, { ...station, socketUrl: 'wss://node-b.example.invalid/ws' }] },
    { ...response, candidates: [station, { ...station, id: 'different', adapterId: 'unknown' }] },
    {
      ...response,
      candidates: [
        { ...station, socketUrl: 'wss://NODE-A.example.invalid' },
        { ...station, id: 'b', socketUrl: 'wss://node-a.example.invalid:443/other' },
      ],
    },
    withStation({ operator: undefined }),
    withStation({ label: 'line\nbreak' }),
    withStation({ expiresAtMs: response.expiresAtMs - 1 }),
    withStation({ budget: { ...station.budget, selectionMaxRequests: 2 } }),
    withStation({ budget: { ...station.budget, uploadMaxMs: 60_001 } }),
    withStation({ budget: { ...station.budget, downloadMaxMs: 0 } }),
    withStation({ budget: { ...station.budget, totalMaxBytes: 8 * 1024 ** 3 + 1 } }),
    withStation({ budget: { ...station.budget, downloadMaxBytes: 0 } }),
    withStation({ budget: { ...station.budget, totalMaxBytes: 10 } }),
    withStation({ control: { kind: 'socket', url: station.control.url } }),
    withStation({ control: { ...station.control, url: 'https://b.node-a.example.invalid/hello' } }),
    withStation({ control: { ...station.control, url: 'http://node-a.example.invalid/hello' } }),
    { ...response, extra: '界'.repeat(12_000) },
  ]) {
    assert.equal(parse(bad), undefined)
  }
  assert.equal(parseCandidateDtoV1(Uint8Array.of(0xFF).buffer), undefined)
  for (const url of [
    'ws://node-a.example.invalid/ws',
    'wss://127.0.0.1/ws',
    'wss://0x7f.1/ws',
    'wss://[::1]/ws',
    'wss://node-a.example.invalid./ws',
    'wss://*.example.invalid/ws',
    'wss://localhost/ws',
    'wss://node-a.example.invalid:0/ws',
    'wss://node-a.example.invalid:65536/ws',
    'wss://node-a.example.invalid:/ws',
    'wss://user@node-a.example.invalid/ws',
    'wss://node-a.example.invalid/ws#f',
    'wss://node-a.example.invalid/ws?q=1',
    'wss://node-a.example.invalid\\ws',
    'wss://node-a.example.invalid/ws\n',
  ]) {
    assert.equal(parse(withStation({ socketUrl: url, control: { kind: 'socket' } })), undefined, url)
  }
})

test('N03: declared endpoints retain port form; HTTPS and WSS use distinct domain evidence', skipNeedsFixture, () => {
  const candidate = parse(response)!.candidates[0]
  assert.equal(candidate.socket.url, station.socketUrl)
  assert.equal(candidate.socket.explicitPort, 51090)
  assert.ok(matchesCandidateDomains(candidate, fixture.matchingDomains))
  assert.ok(!matchesCandidateDomains(candidate, {
    requestdomain: fixture.matchingDomains.wsrequestdomain,
    wsrequestdomain: fixture.matchingDomains.requestdomain,
  }))
  const socketUrl = 'wss://node-a.example.invalid:443/not-a-frozen-path'
  const control = { kind: 'https-request', url: 'https://NODE-A.example.invalid:443/elsewhere' }
  const variant = parse(withStation({ socketUrl, control }))!.candidates[0]
  assert.equal(variant.socket.explicitPort, 443)
  assert.equal(variant.socket.url, socketUrl)
  assert.equal(variant.control.kind === 'https-request' && variant.control.endpoint.url, control.url)
  const { wsrequestdomain } = fixture.matchingDomains
  assert.ok(!matchesCandidateDomains(variant, { wsrequestdomain, requestdomain: ['https://node-a.example.invalid'] }))
  assert.ok(matchesCandidateDomains(variant, { wsrequestdomain, requestdomain: ['https://node-a.example.invalid:443'] }))
  const implicit = parse(withStation({ socketUrl: 'wss://node-a.example.invalid', control: { kind: 'socket' } }))!.candidates[0]
  assert.equal(implicit.socket.explicitPort, null)
  assert.equal(implicit.socket.effectivePort, 443)
  assert.ok(matchesCandidateDomains(implicit, { requestdomain: [], wsrequestdomain }))
})

test('N02: once per active read, Retry-After fences user attempts, no automatic retry or fallback', skipNeedsFixture, async () => {
  const clock = fakeClock()
  let calls = 0
  const read = createCandidateSourceV1({
    clock,
    appKey: 'ps-a',
    isSupportedAdapter: () => false,
    request(input) {
      calls++
      assert.deepEqual(input, {
        path: '/api/v1/apps/ps-a/precision-speed/candidates?useIpHint=false',
        method: 'GET',
        maxResponseBytes: 32768,
        deadlineMs: 30100,
      })
      return operation(calls === 1
        ? { status: 429, headers: { 'Retry-After': '2' }, body: body({ code: 'too_many_requests', message: '限流', details: null }) }
        : { status: 200, headers: {}, body: body(response) })
    },
  })
  const first = read(readRound)
  assert.equal((await read(readRound).result).kind, 'busy')
  assert.deepEqual(await first.result, { kind: 'rate-limited', retryAtMs: 2100 })
  clock.move(1999)
  assert.equal((await read(readRound).result).kind, 'rate-limited')
  clock.move(1)
  assert.equal(calls, 1)
  assert.equal((await read(readRound).result).kind, 'unavailable')
  assert.equal(calls, 2)
  assert.equal(clock.pending(), 0)
})

test('候选路由与查询键对齐设计文件：只接受 useIpHint 与 hasSystemProxy，各至多一次', async () => {
  const paths: string[] = []
  const round = { roundStartedMs: 100, measurementRound: 'round-1' }
  const read = createCandidateSourceV1({
    clock: fakeClock(),
    appKey: 'ps-a',
    isSupportedAdapter: () => true,
    request(input) {
      paths.push(input.path)
      // 这条用例只看出站路径，回执形状不重要。
      return operation({ status: 503, headers: {}, body: body({ code: 'service_unavailable', message: '无合格候选', details: null }) })
    },
  })
  // 未读系统代理时不传 hasSystemProxy；已读时按字面布尔出站。
  await read(round).result
  await read({ ...round, useIpHint: true }).result
  await read({ ...round, hasSystemProxy: false }).result
  await read({ ...round, useIpHint: true, hasSystemProxy: true }).result
  assert.deepEqual(paths, [
    '/api/v1/apps/ps-a/precision-speed/candidates?useIpHint=false',
    '/api/v1/apps/ps-a/precision-speed/candidates?useIpHint=true',
    '/api/v1/apps/ps-a/precision-speed/candidates?useIpHint=false&hasSystemProxy=false',
    '/api/v1/apps/ps-a/precision-speed/candidates?useIpHint=true&hasSystemProxy=true',
  ])
  // 非布尔代理值不猜：直接判 invalid，且不发请求。`true` 这样的字符串不可能来自装配，只用来探守卫。
  const bogus = { ...round, hasSystemProxy: 'true' } as unknown as typeof round & { hasSystemProxy?: boolean }
  const before = paths.length
  assert.equal((await read(bogus).result).kind, 'invalid')
  assert.equal(paths.length, before)
})

test('N02/N04: filter unknown adapters only after whole-batch validation and keep original order', skipNeedsFixture, async () => {
  const clock = fakeClock()
  const other = { ...station, id: 'other', adapterId: 'unknown', socketUrl: 'wss://node-b.example.invalid/ws', control: { kind: 'socket' } }
  const last = { ...other, id: 'last', adapterId: station.adapterId, socketUrl: 'wss://node-c.example.invalid/ws' }
  for (const candidates of [[station, other, last], [station, { ...other, expiresAtMs: 0 }, last]]) {
    const read = createCandidateSourceV1({
      clock,
      appKey: 'ps-a',
      isSupportedAdapter: key => key === station.adapterId,
      request: () => operation({ status: 200, headers: {}, body: body({ ...response, candidates }) }),
    })
    const outcome = await read(readRound).result
    if (candidates[1].expiresAtMs === 0) {
      assert.equal(outcome.kind, 'invalid')
    }
    else {
      assert.equal(outcome.kind, 'ready')
      if (outcome.kind !== 'ready') {
        throw new Error('missing batch')
      }
      assert.deepEqual(outcome.batch.candidates.map(candidate => candidate.id), [station.id, 'last'])
      assert.equal(outcome.batch.deadlineMs, 30_100)
      assert.equal(selectionDeadlineMs(outcome.batch, outcome.batch.candidates[0], 100, true), 1300)
    }
  }
})

test('N04: request consumes snapshot TTL and selection takes the lowest deadline', skipNeedsFixture, async () => {
  for (const elapsed of [699, 700]) {
    const clock = fakeClock()
    clock.move(200)
    const pending = deferred<{ status: number, headers: Record<string, string>, body: ArrayBuffer }>()
    const read = createCandidateSourceV1({ clock, appKey: 'ps-a', isSupportedAdapter: () => true, request: () => pending })
    const result = read(readRound).result
    clock.move(elapsed)
    pending.resolve({ status: 200, headers: {}, body: body({ ...response, expiresAtMs: response.asOfMs + 700 }) })
    const outcome = await result
    if (elapsed === 700) {
      assert.equal(outcome.kind, 'timeout')
    }
    else {
      assert.equal(outcome.kind, 'ready')
      if (outcome.kind !== 'ready') {
        throw new Error('missing batch')
      }
      const { batch } = outcome
      assert.equal(batch.deadlineMs, 1000)
      assert.equal(selectionDeadlineMs(batch, batch.candidates[0], 999, true), 1000)
    }
  }
})

test('N04/N05: candidate request cancellation and whole-round expiration discard late responses', skipNeedsFixture, async () => {
  for (const cancel of [true, false]) {
    const clock = fakeClock()
    const pending = deferred<{ status: number, headers: Record<string, string>, body: ArrayBuffer }>()
    const read = createCandidateSourceV1({ clock, appKey: 'ps-a', isSupportedAdapter: () => true, request: () => pending })
    const attempt = read(readRound)
    if (cancel) {
      attempt.cancel()
    }
    else {
      clock.move(30_000)
    }
    assert.equal((await attempt.result).kind, cancel ? 'cancelled' : 'timeout')
    assert.equal(pending.cancels(), 1)
    pending.resolve({ status: 429, headers: { 'Retry-After': '10' }, body: body(null) })
    assert.equal(clock.pending(), 0)
  }
})

function measurement(options: {
  download?: unknown
  upload?: unknown
  authorized?: boolean
  supported?: boolean
  deadlineMs?: number
  budget?: typeof station.budget
  socketUrl?: string
  waitForDownload?: ReturnType<typeof deferred<unknown>>
  waitForUpload?: ReturnType<typeof deferred<unknown>>
} = {}) {
  const clock = fakeClock()
  const dto = parse(withStation({ budget: options.budget ?? station.budget, socketUrl: options.socketUrl ?? station.socketUrl }))!
  const calls: string[] = []
  const limits: { deadlineMs: number, maxBytes: number }[] = []
  // 下载源与 candidates 同级：它随批次下达，随 identity 进适配器，不出现在候选上。
  // 夹具需要按 T114 重新对账才有该字段，缺失时整批会被解析层拒绝（见 loadFixture 的哈希核对）。
  const expectedRound = { ...identity, download: dto.download }
  const job = measureCandidate({
    batch: { snapshotVersion, measurementRound, download: dto.download, candidates: dto.candidates, deadlineMs: options.deadlineMs ?? 30_100 },
    candidateId: station.id,
    clock,
    adapterFor: id => options.supported !== false && id === station.adapterId
      ? {
          authorize: candidate => options.authorized !== false && candidate.socket.explicitPort === 51090 ? endpointFingerprint : undefined,
          open(candidate, round) {
            assert.equal(candidate.socket.url, station.socketUrl)
            assert.deepEqual(round, expectedRound)
            calls.push('open')
            return {
              download(limit) {
                calls.push('download')
                // 只留预算参数：阶段上下文另带供仪表盘展示的可选回调，不参与本用例的断言。
                limits.push({ deadlineMs: limit.deadlineMs, maxBytes: limit.maxBytes })
                if (options.waitForDownload) {
                  return options.waitForDownload
                }
                clock.move(1024)
                return operation(options.download ?? downloadFact)
              },
              upload(limit) {
                calls.push('upload')
                limits.push({ deadlineMs: limit.deadlineMs, maxBytes: limit.maxBytes })
                if (options.waitForUpload) {
                  return options.waitForUpload
                }
                clock.move(512)
                return operation(options.upload ?? uploadFact)
              },
              close: () => {
                calls.push('close')
              },
            }
          },
        }
      : undefined,
  })
  return { job, clock, calls, limits }
}

test('N05: complete same-station, same-round download and server receipt; reaching the byte cap is limited', skipNeedsFixture, async () => {
  const { job, calls, limits, clock } = measurement()
  assert.deepEqual(await job.result, {
    kind: 'complete',
    download: { bytes: 65536, elapsedMs: 1024, limited: true },
    upload: { bytes: 65536, elapsedMs: 512, limited: true },
  })
  assert.deepEqual(calls, ['open', 'download', 'upload', 'close'])
  assert.deepEqual(limits, [{ deadlineMs: 6100, maxBytes: 65536 }, { deadlineMs: 7124, maxBytes: 65536 }])
  assert.equal(clock.pending(), 0)
})

test('N05: no formal upload after handshake, eight-byte marker, missing end, mismatched station or over-budget download', skipNeedsFixture, async () => {
  for (const download of [
    { opened: true },
    new Uint8Array(8),
    { ...downloadFact, validEnd: undefined },
    { ...downloadFact, endpointFingerprint: 'wrong' },
    { ...downloadFact, effectiveBytes: 65537 },
    { ...downloadFact, elapsedMs: 1025 },
  ]) {
    const { job, calls } = measurement({ download })
    assert.equal((await job.result).kind, 'failed')
    assert.deepEqual(calls, ['open', 'download', 'close'])
  }
})

test('N05: send success, missing receipt, prior-round receipt, or wrong snapshot cannot complete the round', skipNeedsFixture, async () => {
  for (const upload of [
    { sent: true },
    { ...uploadFact, serverReceivedBytes: undefined },
    { ...uploadFact, ackRound: 'previous-round' },
    { ...uploadFact, measurementRound: 'previous-round' },
    { ...uploadFact, snapshotVersion: 'previous-publication' },
    { ...uploadFact, serverReceivedBytes: 65537 },
  ]) {
    const { job } = measurement({ upload })
    assert.deepEqual(await job.result, {
      kind: 'partial',
      reason: 'failed',
      download: { bytes: 65536, elapsedMs: 1024, limited: true },
    })
  }
})

test('N02/N03: missing adapter or exact-endpoint permission makes zero connection attempts', skipNeedsFixture, async () => {
  for (const options of [{ supported: false }, { authorized: false }, { socketUrl: 'wss://node-a.example.invalid:443/ws' }]) {
    const { job, calls } = measurement(options)
    assert.equal((await job.result).kind, 'unavailable')
    assert.deepEqual(calls, [])
  }
})

test('N04/N05: byte caps come from the Hub budget and consumed bytes forbid further work', skipNeedsFixture, async () => {
  const { job, limits } = measurement({
    budget: { ...station.budget, downloadMaxBytes: 20_000_000, uploadMaxBytes: 20_000_000, totalMaxBytes: 20_000_000 },
  })
  assert.equal((await job.result).kind, 'complete')
  assert.equal(limits[0].maxBytes, 20_000_000)
  assert.equal(limits[1].maxBytes, 20_000_000 - 65536)

  // 低于单向上限的 totalMaxBytes 才是唯一截断来源：不再有第二套网络类型上限。
  const { job: downloadCap, limits: downloadLimits } = measurement({
    budget: { ...station.budget, downloadMaxBytes: 40_000, uploadMaxBytes: 40_000, totalMaxBytes: 40_000 },
  })
  assert.equal((await downloadCap.result).kind, 'complete')
  assert.equal(downloadLimits[0].maxBytes, 40_000)
  assert.equal(downloadLimits[1].maxBytes, 40_000 - 65536)
  const { job: uploadCap, calls: uploadCalls } = measurement({ budget: { ...station.budget, totalMaxBytes: 65536 } })
  assert.equal((await uploadCap.result).kind, 'partial')
  assert.deepEqual(uploadCalls, ['open', 'download', 'close'])
})

test('N05: a capped upload at its own deadline is partial; cancellation hides even the download', skipNeedsFixture, async () => {
  for (const cancel of [true, false]) {
    const pending = deferred<unknown>()
    const budget = { ...station.budget, uploadMaxMs: 513 }
    const { job, calls, clock, limits } = measurement({ waitForUpload: pending, budget })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(limits[1], { deadlineMs: 1637, maxBytes: 65536 })
    if (cancel) {
      job.cancel()
    }
    // 适配器在 1637 到点结算；这一层兜底定时器比它晚 250 ms 才触发。
    else {
      clock.move(513 + 250)
    }
    assert.equal((await job.result).kind, cancel ? 'cancelled' : 'partial')
    pending.resolve(uploadFact)
    assert.deepEqual(calls, ['open', 'download', 'upload', 'close'])
    assert.equal(pending.cancels(), 1)
    assert.equal(clock.pending(), 0)
  }
})

test('N04/N05: expired before opening, cancel, and a silent host all stay without a reading', skipNeedsFixture, async () => {
  const expired = measurement({ deadlineMs: 100 })
  assert.equal((await expired.job.result).kind, 'timeout')
  assert.deepEqual(expired.calls, [])
  for (const mode of ['cancel', 'timer']) {
    const pending = deferred<unknown>()
    const { job, clock, calls, limits } = measurement({ waitForDownload: pending, deadlineMs: 1200 })
    assert.equal(limits[0].deadlineMs, 1200)
    if (mode === 'cancel') {
      job.cancel()
    }
    // 宿主一直不回：适配器在 1200 到点结算，兜底定时器在 1450 触发。
    else {
      clock.move(1350, true)
    }
    pending.resolve(downloadFact)
    assert.equal((await job.result).kind, mode === 'cancel' ? 'cancelled' : 'timeout')
    assert.deepEqual(calls, ['open', 'download', 'close'])
    assert.equal(pending.cancels(), 1)
    assert.equal(clock.pending(), 0)
  }

  // 宿主恰在窗口末尾交出事实：新口径下它就是这 10 秒的有效样本，不再判 timeout。
  const pending = deferred<unknown>()
  const { job, clock } = measurement({ waitForDownload: pending, deadlineMs: 1200 })
  clock.move(1100, false)
  pending.resolve(downloadFact)
  assert.equal((await job.result).kind, 'complete')
})
