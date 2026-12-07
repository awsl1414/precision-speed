import type { TestContext, TestOptions } from 'node:test'
import type { ReportingBinding, ReportingCredential, SaveBody, SaveOperation, ScopedResponse } from '../../src/features/result-reporting/contracts.ts'
import type { SpeedTestDependencies } from '../../src/features/speed-test/contracts.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import type { CandidateResponse } from '../../src/platform/speed-test/candidate-source-v1.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createLocalSpeedHistory, createSpeedHistory } from '../../src/features/history/index.ts'
import { composeV1SpeedTest } from '../../src/platform/speed-test/home-v1.ts'
import { wechatSpeedHistoryStorage } from '../../src/platform/wechat/speed-history-storage.ts'

/*
 * 夹具是外部对账产物，缺失属于环境条件而非代码缺陷。因此不在模块顶层断言：一条顶层断言会让
 * 整个文件在加载阶段失败，`node --test` 只记一条文件级失败，本文件 12 条用例既不执行也不计入
 * 汇总数字。改为缺夹具时以 skip 注册（打印原因）并保留全部用例；夹具存在时照旧解析并核对哈希，
 * 哈希不符仍是硬失败。
 */
const origin = 'https://hub.example.invalid'
const fixturePath = process.env.PS_CANDIDATE_FIXTURE
const missingFixture = fixturePath
  ? undefined
  : '需要 PS_CANDIDATE_FIXTURE 指向已对账的 fixture-v1.json（sha256 056e45b9…）'
const skipNeedsFixture: TestOptions = missingFixture ? { skip: missingFixture } : {}

let clockMs: any
let apps: any
let score: any
let response: any
let completion: any
let node: any
let candidateUrl: any

function loadFixture() {
  const bytes = readFileSync(fixturePath!)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '056e45b9bf21eeffe63edbfe812ce5893942850945821bc16d31ee3a29cc609b')
  const parsed = JSON.parse(bytes.toString('utf8'))
  clockMs = parsed.clockMs
  apps = parsed.apps
  score = parsed.score
  response = parsed.candidate.response
  completion = parsed.candidate.completion
  node = response.candidates[0]
  candidateUrl = `${origin}/api/v1/apps/${apps.a.key}/precision-speed/candidates`
}

if (fixturePath) {
  loadFixture()
}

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

type Inputs = Parameters<typeof composeV1SpeedTest>[0]
function rig(input: { config?: string, trusted?: boolean, connection?: Connection, consent?: boolean, authorized?: boolean, known?: boolean, localHistory?: Inputs['localHistory'], reporting?: (now: () => number) => Inputs['reporting'] } = {}) {
  let now = 0
  let consent = input.consent ?? false
  let reads = 0
  let closes = 0
  const timers = new Map<symbol, { at: number, fire: () => void }>()
  const clock = {
    now: () => now,
    calendarNow: () => clockMs + Math.floor(now),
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
  const { home, startRound, reporting } = composeV1SpeedTest({
    origin: input.config ?? `${origin}/`,
    appKey: apps.a.key,
    idleClock: clock,
    localHistory: input.localHistory,
    reporting: input.reporting?.(clock.calendarNow),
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
    reporting,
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

test('N01/N05/N06: 已配置的匿名候选、原轮隐私快照、固定站点双向、时延最小值及当次投影', skipNeedsFixture, async () => {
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
  assert.deepEqual(r.requests.map(({ url, limit, deadline }) => ({ url, limit, deadline })), [{ url: `${candidateUrl}?useIpHint=false`, limit: 32768, deadline: 2000 }])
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
    result: { nodeLabel: node.label, completedAt: clockMs + 1628, networkType: 'wifi', latencyMs: 19, downloadMbps: 0.512, uploadMbps: 1.024 },
  })
  // completion 只带三个绑定令牌：下载源随 RoundIdentity 进适配器，不写进完成事实或记录。
  const { snapshotVersion, endpointFingerprint, measurementRound } = r.calls[0].identity
  assert.deepEqual(await round.completion, {
    snapshotVersion,
    endpointFingerprint,
    measurementRound,
    nodeId: node.id,
    nodeLabel: node.label,
    networkType: 'wifi',
    completedAtMs: clockMs + 1628,
    latencyMs: 19,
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
  assert.equal(r.requests[1].url, `${candidateUrl}?useIpHint=true`)
  assert.equal(r.home.getSnapshot().display?.state.status, 'succeeded')
  r.home.cancel()
  await retry
})

test('N02: 无配置/端口、离线、无兼容键或精确许可均不开连接', skipNeedsFixture, async () => {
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

test('N02/N04: V1 错误、跳转终态和候选超时都不触发选点；429 仅显式重试', skipNeedsFixture, async () => {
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

test('N04: 6 条候选下普通探前五站共 1.2 秒，弱网探前两站共 2 秒，探测平手遵循 Hub 顺序', skipNeedsFixture, async () => {
  for (const [connection, count, deadline] of [['4g', 5, 1200], ['3g', 2, 2000]] as const) {
    const r = rig({ connection })
    const { reply, result } = await startCatalog(r)
    const alternatives = Array.from({ length: 5 }, (_, index) => ({
      ...node,
      id: `alt-${index}`,
      socketUrl: `wss://alt-${index}.example.invalid/ws`,
      control: { kind: 'socket' },
      budget: { ...node.budget, selectionMaxMs: 2000 },
    }))
    reply.task.done(json({ ...response, candidates: [{ ...node, budget: { ...node.budget, selectionMaxMs: 2000 } }, ...alternatives] }))
    await setImmediate()
    // 接收 6 条但只并发探宿主能给的同时建连数，多出的候选不下发探测请求。
    assert.equal(r.calls.length, count)
    assert.deepEqual(r.calls.map(call => call.deadline), Array.from({ length: count }).fill(deadline))
    r.advance(20)
    for (const call of r.calls.slice(0, 2).reverse()) {
      call.task.done({ ...call.identity, validEnd: true, elapsedMs: 20 })
    }
    await setImmediate()
    if (count === 5) {
      // 未结算的三条探测随共享窗口一起裁切，不延长首屏。
      r.advance(1180)
      await setImmediate()
      for (const call of r.calls.slice(2)) {
        assert.equal(call.task.cancellations, 1)
      }
    }
    assert.equal(r.calls[count].phase, 'latency')
    assert.equal(r.calls[count].url, node.control.url)
    r.home.cancel()
    await result
  }
})

test('N05: 上传不同轮回执或无响应时保留证实的下行，不产完整结果', skipNeedsFixture, async () => {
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
    assert.deepEqual(state.completed, { latencyMs: 19, downloadMbps: 0.512 })
    assert.equal(r.calls.length, 6)
    assert.equal(r.closes, 1)
  }
})

test('N05/F08: 切网先于旧连接快照；候选取消、离页和应用后台的晚回调不能推进', skipNeedsFixture, async () => {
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

test('N05: 后台取消下载或下载结束同步中断时，禁止启动上传', skipNeedsFixture, async () => {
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

const historyKey = 'precision-speed:speed-history:v1'
const legacy = { id: 'old-local', channelId: 'old-channel', completedAt: 42, networkType: 'wifi', downloadMbps: 1.7, uploadMbps: 0.9, latencyMs: 3 } as const

function localStorage(t: TestContext) {
  const data = new Map<string, unknown>([[historyKey, [legacy]]])
  const writes: string[] = []
  let failWrite = false
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      getStorageSync: (key: string) => structuredClone(data.get(key) ?? ''),
      setStorageSync(key: string, value: unknown) {
        writes.push(key)
        if (failWrite) {
          throw new Error('fixture: storage unavailable')
        }
        data.set(key, structuredClone(value))
      },
    },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'wx')
  })
  return { data, writes, fail: () => failWrite = true, local: createLocalSpeedHistory(wechatSpeedHistoryStorage) }
}

function appliedReceipt() {
  return {
    action: 'save',
    key: score.roundId,
    outcome: 'applied',
    appliedAtMs: clockMs + 1628,
    result: { resultId: score.actionKey, revision: 'fixture-private-v1', retainedUntilMs: clockMs + 100_000, comparisonKey: 'fixture-private-key' },
  }
}

function reportRig() {
  const policy = score.fixturePolicy
  const binding: ReportingBinding = {
    deployment: 'test',
    apiTarget: origin,
    appId: apps.a.id,
    subjectKind: 'guest',
    subjectId: 'A',
    policy: { maxSubmitAgeMs: policy.maxSubmitAgeMs, receiptWindowMs: policy.receiptTtlMs },
  }
  const credential: ReportingCredential = {
    scope: { deployment: 'test', apiTarget: origin, appId: apps.a.id, subjectKind: 'guest', subjectId: 'A', credentialInstance: {}, continuity: {} },
    credentialExpiresAtMs: policy.policyEndsAtMs,
  }
  // 夹具同时给出身份与凭证：绑定在起测捕获，凭证在提交解析。
  const original = { scope: credential.scope, binding, credential }
  const writes: { id: string, body: SaveBody }[] = []
  const reads: string[] = []
  const reply = pending<ScopedResponse>()
  const listeners = new Set<() => void>()
  let currentBinding: ReportingBinding | undefined = binding
  let currentCredential: ReportingCredential | undefined = credential
  let method = true
  let registered = true
  let secure = true
  let snapshots = 0
  let lookedUp = 0
  const accept = (operation: SaveOperation) => {
    assert.ok(currentCredential)
    assert.equal(operation.authorizeSend(currentCredential), true)
    assert.equal(operation.authorizeSend(currentCredential), false)
  }
  return {
    original,
    writes,
    reads,
    reply,
    get snapshots() { return snapshots },
    get lookedUp() { return lookedUp },
    /** 凭证层面的变化：撤销、过期、恢复。 */
    setCredential: (next?: ReportingCredential) => currentCredential = next,
    /** 身份层面的变化：换号、换主体。 */
    setBinding: (next?: ReportingBinding) => currentBinding = next,
    invalidate: () => listeners.forEach(listener => listener()),
    noMethod: () => method = false,
    noRegistration: () => registered = false,
    noRandom: () => secure = false,
    port(now: () => number): Inputs['reporting'] {
      return {
        appId: apps.a.id,
        deployment: original.scope.deployment,
        now,
        lastReportingFailure: () => undefined,
        readBinding() {
          snapshots++
          return currentBinding
        },
        async resolveCredential(target, deadlineMs) {
          if (!currentBinding || !currentCredential || deadlineMs <= now()) {
            return undefined
          }
          assert.equal(target.subjectId, currentBinding.subjectId)
          return currentCredential
        },
        createSecureUuidV4() {
          if (!secure) {
            throw new Error('fixture: secure random unavailable')
          }
          return score.roundId
        },
        resolveApprovedMethod(bindingValue, fact) {
          lookedUp++
          assert.equal(bindingValue.subjectId, original.binding.subjectId)
          assert.equal(fact.nodeId, node.id)
          assert.equal(fact.measurementRound, 'hub-local-1')
          assert.equal(fact.snapshotVersion, response.snapshotVersion)
          assert.equal(fact.endpointFingerprint, completion.endpointFingerprint)
          return method ? score.summary.methodId : undefined
        },
        readSaveRegistration: (_, nodeId, methodId) => registered && nodeId === node.id && methodId === score.summary.methodId ? policy : undefined,
        subscribeInvalidation(invalidate) {
          listeners.add(invalidate)
          return () => {
            listeners.delete(invalidate)
          }
        },
        async save(operation, body) {
          if (!currentCredential) {
            throw new Error('reporting credential unavailable')
          }
          accept(operation)
          writes.push({ id: operation.roundId, body })
          return reply.result
        },
        async readSaveReceipt(operation) {
          if (!currentCredential) {
            throw new Error('reporting credential unavailable')
          }
          accept(operation)
          reads.push(operation.roundId)
          return { scope: currentCredential.scope, status: 200, body: appliedReceipt() }
        },
        recordFailure() {},
      }
    },
  }
}

test('S01/S02/F08: 首页重复开始同一轮，本机先保存，原动作一次私存，丢回执只查原键', skipNeedsFixture, async (t) => {
  const disk = localStorage(t)
  const report = reportRig()
  const r = rig({ connection: 'wifi', localHistory: disk.local, reporting: report.port })
  assert.equal(report.snapshots, 0)
  const first = r.home.start()
  const reads = report.snapshots
  assert.equal(r.home.start(), first)
  assert.equal(report.snapshots, reads)
  await setImmediate()
  r.requests[0].task.done(json(response))
  await setImmediate()
  for (const [index, ms] of [11, 28.25, 34, 19].entries()) {
    await control(r, index, ms)
  }
  await direction(r, 'download')
  assert.deepEqual(disk.writes, [])
  await direction(r, 'upload')
  const outcome = await first
  assert.equal(outcome?.status, 'succeeded')
  assert.equal(outcome.localHistory?.kind, 'retained')
  const id = outcome.localHistory.id
  assert.match(id, /^local-v1-/)
  assert.deepEqual(disk.writes, [historyKey])
  assert.deepEqual(createLocalSpeedHistory(wechatSpeedHistoryStorage).list(), {
    status: 'ready',
    value: [{
      id,
      source: 'v1-local',
      nodeId: node.id,
      nodeLabel: node.label,
      completedAt: clockMs + 1628,
      networkType: 'wifi',
      latencyMs: 19,
      downloadMbps: 0.512,
      uploadMbps: 1.024,
    }, legacy],
  })
  assert.equal(r.reporting.status(), 'sending')
  // 只发 {summary}；旧 consentRevision 已从合同删除，带之会被 Hub 以未知字段 422 拒绝。
  assert.deepEqual(report.writes, [{
    id: score.roundId,
    body: { summary: {
      nodeId: node.id,
      methodId: score.summary.methodId,
      completedAtMs: clockMs + 1628,
      latencyMs: 19,
      downloadBps: 512_000,
      uploadBps: 1_024_000,
    } },
  }])
  report.reply.done({ scope: report.original.scope, status: 503, body: null })
  await setImmediate()
  assert.equal(r.reporting.status(), 'pending')
  assert.deepEqual(report.reads, [])
  await Promise.all([r.reporting.checkReceipt(), r.reporting.checkReceipt()])
  assert.equal(r.reporting.status(), 'confirmed')
  assert.deepEqual(report.reads, [score.roundId])
  assert.equal(disk.local.deleteLocalRecord(legacy.id), 'deleted')
  assert.equal(r.home.getSnapshot().state.status, 'succeeded')
  const sharedHistory = createSpeedHistory(wechatSpeedHistoryStorage, {
    read: () => assert.fail('V1 本机记录不能查询旧排行'),
    withDeletionStatus: () => assert.fail('删除 V1 本机记录不能核对旧排行'),
  }, disk.local)
  const stored = sharedHistory.getRecord(id)
  assert.equal(stored.status, 'ready')
  assert.ok(stored.value)
  assert.deepEqual(await sharedHistory.getPublication(stored.value), { status: 'unassociated' })
  assert.equal(await sharedHistory.deleteRecord(id, 'local'), 'deleted')
  assert.equal(r.home.getSnapshot().state.status, 'idle')
  assert.equal(report.writes.length, 1)
})

test('S01-C/S02-A/N05-E: 权限或登记缺失不阻止本机成绩，不完整或迟到不保存', skipNeedsFixture, async (t) => {
  const disk = localStorage(t)
  for (const mode of ['missing', 'late', 'withdraw-regrant', 'away-back', 'expired', 'method', 'registration', 'random', 'single', 'station', 'cancel'] as const) {
    const report = reportRig()
    if (mode === 'missing' || mode === 'late') {
      report.setCredential()
    }
    if (mode === 'expired') {
      report.setCredential({ ...report.original.credential, credentialExpiresAtMs: clockMs + 100 })
    }
    if (mode === 'method') {
      report.noMethod()
    }
    if (mode === 'registration') {
      report.noRegistration()
    }
    if (mode === 'random') {
      report.noRandom()
    }
    const r = rig({ connection: 'wifi', localHistory: disk.local, reporting: report.port })
    const count = disk.writes.length
    const round = await throughLatency(r)
    if (mode === 'late') {
      report.setCredential(report.original.credential)
    }
    if (mode === 'withdraw-regrant' || mode === 'away-back') {
      report.setCredential(mode === 'withdraw-regrant' ? undefined : report.original.credential)
      report.setBinding(mode === 'withdraw-regrant' ? report.original.binding : { ...report.original.binding, subjectId: 'B' })
      report.invalidate()
      report.setCredential(report.original.credential)
    }
    await direction(r, 'download')
    if (mode === 'cancel') {
      r.home.cancel()
    }
    await direction(r, 'upload', mode === 'single' ? { validEnd: false } : mode === 'station' ? { endpointFingerprint: 'other-station' } : {})
    const stopped = mode === 'single' || mode === 'station' || mode === 'cancel'
    assert.equal((await round.result)?.status, stopped ? 'stopped' : 'succeeded', mode)
    assert.equal(disk.writes.length, count + (stopped ? 0 : 1), mode)
    assert.equal(r.reporting.status(), 'local-only', mode)
    assert.deepEqual(report.writes, [], mode)
    assert.deepEqual(report.reads, [], mode)
  }
})

test('S02: 换号后拒收迟到回执且不查证；本机写失败不影响合格原轮私存', skipNeedsFixture, async (t) => {
  const disk = localStorage(t)
  disk.fail()
  const report = reportRig()
  const r = rig({ connection: 'wifi', localHistory: disk.local, reporting: report.port })
  const round = await throughLatency(r)
  await direction(r, 'download')
  await direction(r, 'upload')
  const outcome = await round.result
  assert.equal(outcome?.status, 'succeeded')
  assert.deepEqual(outcome.localHistory, { kind: 'not-retained' })
  assert.deepEqual(disk.data.get(historyKey), [legacy])
  assert.equal(report.writes.length, 1)
  report.setBinding({ ...report.original.binding, subjectKind: 'member', subjectId: 'B' })
  report.invalidate()
  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt() })
  await setImmediate()
  assert.equal(r.reporting.status(), 'local-only')
  await r.reporting.checkReceipt()
  assert.deepEqual(report.reads, [])
  assert.equal(r.home.getSnapshot().state.status, 'succeeded')
  assert.deepEqual(disk.writes, [historyKey])
  assert.equal(r.requests.length, 1)
})

test('V1 重启同一时刻不覆盖记录；与旧格式共享最近 100 条，本机淘汰不派发删除通知', skipNeedsFixture, (t) => {
  const disk = localStorage(t)
  const original = Array.from({ length: 100 }, (_, i) => ({ ...legacy, id: `old-${i}`, completedAt: 1000 - i }))
  disk.data.set(historyKey, original)
  const fact = { source: 'v1-local', nodeId: node.id, nodeLabel: node.label, completedAt: 2000, networkType: 'wifi', latencyMs: 0.125, uploadMbps: 0.000123, downloadMbps: 0.42 } as const
  const observed: string[] = []
  disk.local.onDeleted(id => observed.push(id))
  const first = disk.local.saveV1Completion(fact)
  const restart = createLocalSpeedHistory(wechatSpeedHistoryStorage)
  const second = restart.saveV1Completion(fact)
  assert.ok(first && second && first.id !== second.id)
  const current = restart.list()
  assert.equal(current.status, 'ready')
  assert.deepEqual(current.value, [{ ...fact, ...second }, { ...fact, ...first }, ...original.slice(0, 98)])
  assert.deepEqual(observed, [])
})

test('可用测速端口但未装配私存权限时，首页仍把完整一轮写入共享微信历史', skipNeedsFixture, async (t) => {
  const disk = localStorage(t)
  const r = rig({ connection: 'wifi', localHistory: disk.local })
  const round = await throughLatency(r)
  await direction(r, 'download')
  await direction(r, 'upload')
  const outcome = await round.result
  assert.equal(outcome?.status, 'succeeded')
  assert.equal(outcome.localHistory?.kind, 'retained')
  assert.equal(r.reporting.status(), 'local-only')
  assert.deepEqual(disk.writes, [historyKey])
  const local = createLocalSpeedHistory(wechatSpeedHistoryStorage)
  assert.equal(local.getRecord(outcome.localHistory.id).status, 'ready')
})
