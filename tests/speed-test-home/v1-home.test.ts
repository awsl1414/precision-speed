/* eslint-disable test/no-import-node-test -- 与仓库现有 Node 测试入口一致。 */
import type { SpeedTestDependencies } from '../../src/features/speed-test/contracts.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import type { CandidateResponse } from '../../src/platform/speed-test/candidate-source-v1.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { composeV1SpeedTest } from '../../src/platform/speed-test/home-v1.ts'

const fixturePath = process.env.PS_CANDIDATE_FIXTURE
assert.ok(fixturePath, 'Set PS_CANDIDATE_FIXTURE to the reconciled fixture-v1.json path')
const fixtureBytes = readFileSync(fixturePath)
assert.equal(createHash('sha256').update(fixtureBytes).digest('hex'), '056e45b9bf21eeffe63edbfe812ce5893942850945821bc16d31ee3a29cc609b')
const { clockMs, apps, candidate: { response, completion } } = JSON.parse(fixtureBytes.toString('utf8'))
const node = response.candidates[0]
const origin = 'https://hub.example.invalid:443'
const candidateUrl = `${origin}/api/v1/apps/${apps.a.key}/precision-speed/speed-tests/candidates`

type Connection = Awaited<ReturnType<SpeedTestDependencies['readConnection']>>

function json(value: unknown, status = 200, headers: CandidateResponse['headers'] = {}): CandidateResponse {
  return { status, headers, body: new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer }
}

function pending<T>() {
  let done!: (value: T) => void
  let cancellations = 0
  const result = new Promise<T>(resolve => done = resolve)
  return {
    result,
    done,
    cancel() { cancellations++ },
    get cancellations() { return cancellations },
  }
}

function rig(input: { config?: string, trusted?: boolean, connection?: Connection, consent?: boolean, authorized?: boolean, known?: boolean } = {}) {
  let now = 0
  let consent = input.consent ?? false
  let reads = 0
  let closes = 0
  const timers = new Map<symbol, { at: number, fire: () => void }>()
  const clock = {
    now: () => now,
    calendarNow: () => clockMs + now,
    schedule(delay: number, fire: () => void) {
      const key = Symbol('timer')
      timers.set(key, { at: now + delay, fire })
      return () => {
        timers.delete(key)
      }
    },
  }
  function advance(ms: number) {
    now += ms
    for (const [key, timer] of timers) {
      if (timer.at <= now) {
        timers.delete(key)
        timer.fire()
      }
    }
  }
  const connections: ReturnType<typeof pending<Connection>>[] = []
  const watchers = new Set<(type: Connection) => void>()
  const requests: { url: string, limit: number, deadline: number, task: ReturnType<typeof pending<CandidateResponse>> }[] = []
  const calls: { phase: string, identity: Parameters<V1MeasurementAdapter['open']>[1], url: string, deadline: number, maxBytes?: number, task: ReturnType<typeof pending<any>> }[] = []
  let opens = 0
  const adapter: V1MeasurementAdapter = {
    authorize: candidate => input.authorized === false
      ? undefined
      : candidate.id === node.id
        ? (candidate.socket.url === node.socketUrl && candidate.control.kind === 'https-request'
          && candidate.control.endpoint.url === node.control.url
            ? completion.endpointFingerprint
            : undefined)
        : `test-${candidate.id}`,
    control({ candidate, identity, purpose, deadlineMs }) {
      const task = pending<Awaited<ReturnType<V1MeasurementAdapter['control']>['result']>>()
      calls.push({ phase: purpose, identity, url: candidate.control.kind === 'https-request' ? candidate.control.endpoint.url : candidate.socket.url, deadline: deadlineMs, task })
      return task
    },
    open(candidate, identity) {
      opens++
      function phase(direction: string, limits: { deadlineMs: number, maxBytes: number }) {
        const task = pending<unknown>()
        calls.push({ phase: direction, identity, url: candidate.socket.url, deadline: limits.deadlineMs, maxBytes: limits.maxBytes, task })
        return task
      }
      return {
        download: limits => phase('download', limits),
        upload: limits => phase('upload', limits),
        close() { closes++ },
      }
    },
  }
  const { home, startRound } = composeV1SpeedTest({
    origin: input.config ?? `${origin}/`,
    appKey: apps.a.key,
    idleClock: clock,
    readIpHintConsent() {
      reads++
      return consent
    },
    connection: {
      subscribeConnection(watch) {
        watchers.add(watch)
        return () => {
          watchers.delete(watch)
        }
      },
      readConnection() {
        assert.equal(watchers.size, 1)
        const task = pending<Connection>()
        connections.push(task)
        if (input.connection) {
          task.done(input.connection)
        }
        return task.result
      },
    },
    ...(input.trusted === false
      ? {}
      : { trusted: {
          clock,
          adapterFor: id => input.known !== false && id === node.adapterId ? adapter : undefined,
          candidates: {
            get({ url, maxResponseBytes, deadlineMs }) {
              const task = pending<CandidateResponse>()
              requests.push({ url, limit: maxResponseBytes, deadline: deadlineMs, task })
              return task
            },
          },
        } }),
  })
  return {
    home,
    startRound,
    requests,
    calls,
    advance,
    connections,
    watchers,
    timers,
    consent(value: boolean) { consent = value },
    connectionEvent(type: Connection) {
      for (const watch of watchers) {
        watch(type)
      }
    },
    get opens() { return opens },
    get closes() { return closes },
    get reads() { return reads },
  }
}

type Rig = ReturnType<typeof rig>

async function startCatalog(r: Rig) {
  const result = r.home.start()
  assert.ok(result)
  await setImmediate()
  return { result, reply: r.requests.at(-1)! }
}

async function control(r: Rig, index: number, elapsedMs: number) {
  const call = r.calls[index]
  r.advance(elapsedMs)
  call.task.done({ ...call.identity, elapsedMs, validEnd: true })
  await setImmediate()
}

async function throughLatency(r: Rig) {
  const round = await startCatalog(r)
  round.reply.task.done(json(response))
  await setImmediate()
  for (const [index, ms] of [11, 28, 34, 19].entries()) {
    await control(r, index, ms)
  }
  return round
}

async function direction(r: Rig, kind: 'download' | 'upload', override: object = {}) {
  const call = r.calls.at(-1)!
  assert.equal(call.phase, kind)
  const fact = completion[kind]
  r.advance(fact.elapsedMs)
  call.task.done({ ...fact, ...call.identity, direction: kind, ...(kind === 'upload' ? { ackRound: call.identity.measurementRound } : {}), ...override })
  await setImmediate()
}

test('N01/N05/N06: 已配置的匿名候选、原轮隐私快照、固定站点双向、时延中位数及当次投影', async () => {
  const r = rig()
  const seen: string[] = []
  const stop = r.home.subscribe(({ state }) => seen.push(state.status === 'running' ? state.phase : state.status))
  assert.equal(r.home.getSnapshot().state.status, 'idle')
  assert.equal(r.requests.length, 0)
  const round = r.startRound()
  assert.ok(round)
  const { result } = round
  assert.equal(r.home.start(), result)
  assert.equal(r.home.getSnapshot().display?.state.status, 'idle')
  r.consent(true)
  r.connections[0].done('wifi')
  await setImmediate()
  assert.equal(r.reads, 1)
  assert.deepEqual(r.requests.map(({ url, limit, deadline }) => ({ url, limit, deadline })), [{ url: `${candidateUrl}?use_ip_hint=false`, limit: 32768, deadline: 2000 }])
  assert.equal(r.home.getSnapshot().display?.state.status, 'idle')
  stop()
  r.requests[0].task.done(json(response))
  await setImmediate()
  for (const [i, ms] of [11, 28, 34, 19].entries()) {
    await control(r, i, ms)
  }
  assert.equal(r.home.getSnapshot().state.status, 'running')
  await direction(r, 'download')
  const progressing = r.home.getSnapshot().state
  assert.equal(progressing.status, 'running')
  assert.equal(progressing.phase, 'upload')
  assert.equal(progressing.completed.downloadMbps, 0.512)
  await direction(r, 'upload')
  const state = await result
  assert.deepEqual(state, {
    status: 'succeeded',
    roundId: 'hub-local-1',
    probeMs: 11,
    controlKind: 'https-request',
    budgetLimited: { upload: true },
    result: { nodeLabel: node.label, completedAt: clockMs + 1628, networkType: 'wifi', latencyMs: 28, downloadMbps: 0.512, uploadMbps: 1.024 },
  })
  assert.deepEqual(await round.completion, {
    ...r.calls[0].identity,
    nodeId: node.id,
    completedAtMs: clockMs + 1628,
    latencyMs: 28,
    download: { bytes: 65536, elapsedMs: 1024, limited: false },
    upload: { bytes: 65536, elapsedMs: 512, limited: true },
  })
  assert.deepEqual(seen, ['connecting', 'connecting'])
  assert.deepEqual(r.calls.map(call => [call.phase, call.url, call.maxBytes]), [
    ...['selection', 'latency', 'latency', 'latency'].map(phase => [phase, node.control.url, undefined]),
    ['download', node.socketUrl, 65536],
    ['upload', node.socketUrl, 65536],
  ])
  assert.ok(r.calls.every(call => call.identity.measurementRound === 'hub-local-1'
    && call.identity.snapshotVersion === response.snapshotVersion && call.identity.endpointFingerprint === completion.endpointFingerprint))
  assert.equal(r.opens, 1)
  assert.equal(r.closes, 1)
  assert.equal(r.watchers.size + r.timers.size, 0)
  const retry = r.home.start()
  r.connections[1].done('4g')
  await setImmediate()
  assert.equal(r.requests[1].url, `${candidateUrl}?use_ip_hint=true`)
  assert.equal(r.home.getSnapshot().display?.state.status, 'succeeded')
  r.home.cancel()
  await retry
})

test('N02: 无配置/端口、离线、无兼容键或精确许可均不开连接', async () => {
  for (const [input, requests, reason] of [
    [{ trusted: false }, 0, 'unconfigured'],
    [{ config: 'https://user@hub.example.invalid' }, 0, 'unconfigured'],
    [{ config: 'https://hub.example.invalid/extra' }, 0, 'unconfigured'],
    [{ config: 'https://127.0.0.1' }, 0, 'unconfigured'],
    [{ connection: 'offline' }, 0, 'offline'],
    [{ known: false }, 1, 'no-node'],
    [{ authorized: false }, 1, 'measurement-unavailable'],
  ] as const) {
    const r = rig({ connection: 'wifi', ...input })
    const { result, reply } = await startCatalog(r)
    reply?.task.done(json(response))
    const outcome = await result
    assert.equal(outcome?.status, 'stopped')
    assert.equal(outcome.reason, reason)
    assert.equal(r.requests.length, requests)
    assert.equal(r.calls.length + r.timers.size + r.watchers.size + r.opens, 0)
  }
})

test('N02/N04: V1 错误、跳转终态和候选超时都不触发选点；429 仅显式重试', async () => {
  const r = rig({ connection: 'wifi' })
  const { result, reply } = await startCatalog(r)
  const limited = { code: 'too_many_requests', message: '限流', details: null }
  reply.task.done(json(limited, 429, { 'Retry-After': '2' }))
  assert.equal((await result as { reason: string }).reason, 'rate-limited')
  r.advance(1999)
  assert.equal((await r.home.start() as { reason: string }).reason, 'rate-limited')
  r.advance(1)
  assert.equal(r.requests.length, 1)
  const again = await startCatalog(r)
  again.reply.task.done(json(limited, 429))
  assert.equal((await again.result as { reason: string }).reason, 'rate-limited')
  for (const [httpStatus, body, reason] of [
    [302, response, 'http'],
    [503, { code: 'service_unavailable', message: '无可用发布', details: null }, 'no-node'],
    [200, { ...response, version: 2 }, 'http'],
  ] as const) {
    const error = await startCatalog(r)
    error.reply.task.done(json(body, httpStatus))
    assert.equal((await error.result as { reason: string }).reason, reason)
  }
  const timeout = await startCatalog(r)
  r.advance(2000)
  assert.equal((await timeout.result as { reason: string }).reason, 'timeout')
  assert.equal(timeout.reply.task.cancellations, 1)
  timeout.reply.task.done(json(response))
  await setImmediate()
  assert.equal(r.calls.length + r.timers.size + r.watchers.size, 0)
})

test('N04: 三站共 1.2 秒，弱网前两站共 2 秒，探测平手遵循 Hub 顺序', async () => {
  for (const [connection, count, deadline] of [['4g', 3, 1200], ['3g', 2, 2000]] as const) {
    const r = rig({ connection })
    const { reply, result } = await startCatalog(r)
    const alternatives = ['b', 'c'].map(id => ({ ...node, id, socketUrl: `wss://${id}.example.invalid/ws`, control: { kind: 'socket' }, budget: { ...node.budget, selectionMaxMs: 2000 } }))
    reply.task.done(json({ ...response, candidates: [{ ...node, budget: { ...node.budget, selectionMaxMs: 2000 } }, ...alternatives] }))
    await setImmediate()
    assert.deepEqual(r.calls.map(call => call.deadline), Array.from({ length: count }).fill(deadline))
    r.advance(20)
    for (const call of r.calls.slice(0, 2).reverse()) {
      call.task.done({ ...call.identity, validEnd: true, elapsedMs: 20 })
    }
    await setImmediate()
    if (count === 3) {
      assert.equal(r.calls.length, 3)
      r.advance(1180)
      await setImmediate()
      assert.equal(r.calls[2].task.cancellations, 1)
    }
    assert.equal(r.calls[count].phase, 'latency')
    assert.equal(r.calls[count].url, node.control.url)
    r.home.cancel()
    await result
  }
})

test('N05: 上传不同轮回执或无响应时保留证实的下行，不产完整结果', async () => {
  for (const timeout of [false, true]) {
    const r = rig({ connection: 'wifi' })
    const round = await throughLatency(r)
    const handle = r.startRound()
    assert.ok(handle)
    await direction(r, 'download')
    if (timeout) {
      r.advance(6000)
    }
    else {
      await direction(r, 'upload', { ackRound: 'another-round' })
    }
    const state = await round.result
    assert.equal(state?.status, 'stopped')
    assert.equal(await handle.completion, undefined)
    assert.equal(state.failedPhase, 'upload')
    assert.equal(state.reason, timeout ? 'timeout' : 'protocol')
    assert.deepEqual(state.completed, { latencyMs: 28, downloadMbps: 0.512 })
    assert.equal(r.calls.length, 6)
    assert.equal(r.closes, 1)
  }
})

test('N05/F08: 切网先于旧连接快照；候选取消、离页和应用后台的晚回调不能推进', async () => {
  const switching = rig()
  const reading = switching.home.start()
  switching.connectionEvent('wifi')
  switching.connections[0].done('wifi')
  assert.equal((await reading as { reason: string }).reason, 'network-changed')
  await setImmediate()
  assert.equal(switching.requests.length, 0)
  for (const end of ['cancel', 'onPageUnload', 'onAppHide'] as const) {
    const r = rig({ connection: 'wifi' })
    const original = await startCatalog(r)
    const staleHandle = r.startRound()
    assert.ok(staleHandle)
    r.home[end]()
    assert.equal((await original.result as { reason: string }).reason, end === 'onAppHide' ? 'background' : 'cancelled')
    assert.equal(original.reply.task.cancellations, 1)
    if (end !== 'cancel') {
      assert.equal(await r.home.start(), undefined)
      r.home.onPageShow()
    }
    const retry = await startCatalog(r)
    assert.equal(r.requests.length, 2)
    staleHandle.cancel()
    assert.equal(await staleHandle.completion, undefined)
    original.reply.task.done(json(response))
    await setImmediate()
    assert.equal(r.calls.length, 0)
    retry.reply.task.done(json(response))
    await setImmediate()
    assert.equal(r.calls[0].identity.measurementRound, 'hub-local-2')
    r.home.cancel()
    await retry.result
    assert.equal(r.calls[0].task.cancellations, 1)
    assert.equal(r.timers.size + r.watchers.size + r.opens, 0)
  }
})

test('N05: 后台取消下载或下载结束同步中断时，禁止启动上传', async () => {
  for (const onUploadAnnouncement of [false, true]) {
    const r = rig({ connection: 'wifi' })
    const round = await throughLatency(r)
    const download = r.calls.at(-1)!
    assert.equal(download.phase, 'download')
    if (onUploadAnnouncement) {
      r.home.subscribe(({ state }) => {
        if (state.status === 'running' && state.phase === 'upload') {
          r.connectionEvent('wifi')
        }
      })
    }
    else {
      r.home.onAppHide()
    }
    await direction(r, 'download')
    assert.equal((await round.result as { reason: string }).reason, onUploadAnnouncement ? 'network-changed' : 'background')
    assert.equal(r.calls.length, 5)
    assert.equal(r.closes, 1)
    assert.equal(r.timers.size + r.watchers.size, 0)
  }
})
