import type {
  ConnectionType,
  EgressHint,
  SpeedTestCandidate,
  SpeedTestChannel,
  SpeedTestChannelFailureKind,
  SpeedTestDependencies,
  SpeedTestLatencySample,
  SpeedTestRequest,
  SpeedTestRequestContext,
  SpeedTestResult,
  SpeedTestState,
  SpeedTestThroughputSample,
} from '../../src/features/speed-test/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目用 Node 自带运行器执行固定样本，无需增加测试依赖。
import { test } from 'node:test'
import { applicableCandidates, rankCandidates } from '../../src/features/speed-test/candidates.ts'
import { createSpeedTest, getSpeedTestTrafficLimits } from '../../src/features/speed-test/index.ts'
import { latencyMin, throughputMbps } from '../../src/features/speed-test/measurement.ts'

const KIB = 1024
const MIB = 1024 * KIB
const CALENDAR_MS = 1_800_000_000_000

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function createClock() {
  let now = 0
  const timers = new Set<{ at: number, callback: () => void }>()
  return {
    now: () => now,
    calendarNow: () => CALENDAR_MS + now,
    schedule(delayMs: number, callback: () => void) {
      assert.ok(delayMs > 0)
      const timer = { at: now + delayMs, callback }
      timers.add(timer)
      return () => {
        timers.delete(timer)
      }
    },
    elapse(ms: number) {
      now += ms
    },
    advanceTo(target: number) {
      for (;;) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0]
        if (!next || next.at > target) {
          break
        }
        now = Math.max(now, next.at)
        timers.delete(next)
        next.callback()
      }
      now = target
    },
    get timerCount() { return timers.size },
  }
}

type Phase = 'probe' | 'latency' | 'download' | 'upload'

interface RequestRecord {
  channelId: string
  phase: Phase
  bytes?: number
  context: SpeedTestRequestContext
  aborts: number
  ended: boolean
  resolve: (sample: SpeedTestLatencySample | SpeedTestThroughputSample) => void
  reject: (error: unknown) => void
}

function assertClose(actual: number | null | undefined, expected: number): void {
  assert.ok(typeof actual === 'number')
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≈ ${expected}`)
}

function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

function setup(options: {
  type?: ConnectionType
  readConnection?: SpeedTestDependencies['readConnection']
  lookupEgress?: SpeedTestDependencies['lookupEgress']
  readCandidates?: (channelFor: (id: string) => SpeedTestChannel) => readonly SpeedTestCandidate[]
  subscribeConnection?: SpeedTestDependencies['subscribeConnection']
  onSuccess?: SpeedTestDependencies['onSuccess']
  onRequest?: (record: RequestRecord) => void
  onAbort?: (record: RequestRecord) => void
  manualProbes?: boolean
} = {}) {
  const clock = createClock()
  const requests: RequestRecord[] = []
  const probes: RequestRecord[] = []
  const results: SpeedTestResult[] = []
  const states: SpeedTestState[] = []
  const connectionListeners = new Set<(type: ConnectionType) => void>()
  let round = 0
  let channelId: string | null = 'measure-v1'
  let candidateReads = 0
  let state: SpeedTestState = { status: 'idle' }

  function channelFor(id: string): SpeedTestChannel {
    function send<T extends SpeedTestLatencySample>(
      phase: Phase,
      context: SpeedTestRequestContext,
      bytes?: number,
    ): SpeedTestRequest<T> {
      assert.equal(requests.some(request => !request.ended), false)
      const activeProbes = probes.filter(request => !request.ended).length
      assert.ok(phase === 'probe' ? activeProbes < 2 : activeProbes === 0)
      const sample = deferred<SpeedTestLatencySample | SpeedTestThroughputSample>()
      const record: RequestRecord = {
        channelId: id,
        phase,
        bytes,
        context,
        aborts: 0,
        ended: false,
        resolve(value) {
          record.ended = true
          sample.resolve(value)
        },
        reject(error) {
          record.ended = true
          sample.reject(error)
        },
      }
      const calls = phase === 'probe' ? probes : requests
      calls.push(record)
      options.onRequest?.(record)
      if (phase === 'probe' && !options.manualProbes) {
        record.resolve({ elapsedMs: 0 })
      }
      return {
        promise: sample.promise as Promise<T>,
        abort() {
          record.aborts++
          record.ended = true
          options.onAbort?.(record)
        },
      }
    }

    return {
      id,
      ping(context) {
        return send(state.status === 'running' && state.phase === 'connecting' ? 'probe' : 'latency', context)
      },
      download: (bytes, context) => send('download', context, bytes),
      upload: (bytes, context) => send('upload', context, bytes),
    }
  }

  const testSession = createSpeedTest({
    clock,
    createRoundId: () => `round-${++round}`,
    readCandidates() {
      candidateReads++
      if (options.readCandidates) {
        return options.readCandidates(channelFor)
      }
      if (channelId === null) {
        return []
      }
      const channel = channelFor(channelId)
      return [{
        nodeId: 'node-default',
        label: '测试节点',
        province: null,
        carrier: null,
        profiles: {
          wifi: { methodId: `${channelId}-wifi`, channel },
          conservative: { methodId: `${channelId}-conservative`, channel },
        },
      }]
    },
    lookupEgress: options.lookupEgress,
    readConnection: options.readConnection ?? (() => Promise.resolve(options.type ?? 'wifi')),
    subscribeConnection: options.subscribeConnection ?? ((listener) => {
      connectionListeners.add(listener)
      return () => {
        connectionListeners.delete(listener)
      }
    }),
    onSuccess(result) {
      results.push(result)
      return options.onSuccess?.(result)
    },
  })
  testSession.subscribe((next) => {
    state = next
    states.push(next)
  })

  return {
    testSession,
    requests,
    probes,
    results,
    states,
    clock,
    connectionListeners,
    get candidateReads() { return candidateReads },
    setChannel(id: string | null) { channelId = id },
    connectionChange(type: ConnectionType) {
      for (const listener of connectionListeners) {
        listener(type)
      }
    },
    async complete(elapsedMs: number, bytes = requests.at(-1)?.bytes) {
      const request = requests.at(-1)
      assert.ok(request)
      clock.advanceTo(clock.now() + Math.max(0, elapsedMs))
      request.resolve(bytes === undefined ? { elapsedMs } : { elapsedMs, bytes })
      await flush()
    },
    assertClean() {
      assert.equal(clock.timerCount, 0)
      assert.equal(connectionListeners.size, 0)
    },
  }
}

type Fixture = ReturnType<typeof setup>

interface CatalogEntry {
  readonly id: string
  readonly province?: EgressHint['province']
  readonly carrier?: EgressHint['carrier']
  readonly wifiOnly?: boolean
}

function catalog(entries: readonly CatalogEntry[]) {
  return (channelFor: (id: string) => SpeedTestChannel) => entries.map(({ id, province = null, carrier = null, wifiOnly }) => {
    const channel = channelFor(id)
    return {
      nodeId: id,
      label: `节点 ${id}`,
      province,
      carrier,
      profiles: {
        wifi: { methodId: `${id}-wifi`, channel },
        ...(!wifiOnly && { conservative: { methodId: `${id}-conservative`, channel } }),
      },
    }
  })
}

function lookupFixture() {
  const hint = deferred<EgressHint>()
  const calls: SpeedTestRequestContext[] = []
  let aborts = 0
  return {
    hint,
    calls,
    get aborts() { return aborts },
    lookup(context: SpeedTestRequestContext) {
      calls.push(context)
      return {
        promise: hint.promise,
        abort() {
          aborts++
        },
      }
    },
  }
}

async function reachUpload(fixture: Fixture): Promise<void> {
  await flush()
  // 三次正式往返取最小值：样本递减并夹一个回升值，验证读数不会被后到的更大样本抬高。
  for (const elapsed of [62, 31, 25, 100, 300]) {
    await fixture.complete(elapsed)
  }
}

test('按同通道顺序发出七个单飞请求，发布暂时读数并提交一条原始成绩', async () => {
  const fixture = setup({ onSuccess: () => Promise.reject(new Error('历史不可写')) })
  const { testSession, requests, results, states } = fixture
  assert.deepEqual(testSession.getState(), { status: 'idle' })
  const outcome = testSession.start()
  fixture.setChannel('measure-v2')
  assert.equal(testSession.start(), outcome)
  await reachUpload(fixture)
  assert.equal(testSession.start(), outcome)
  assert.equal(fixture.candidateReads, 1)
  assert.equal(fixture.probes.length, 1)
  assert.equal(fixture.probes[0].context.seq, 1)
  const upload = testSession.getState()
  assert.equal(upload.status, 'running')
  assert.equal(upload.roundId, 'round-1')
  assert.equal(upload.phase, 'upload')
  assert.equal(upload.reading, null)
  assert.equal(upload.completed.latencyMs, 25)
  assert.equal(upload.completed.uploadMbps, undefined)
  assertClose(upload.completed.downloadMbps, 17.03936)
  await fixture.complete(100)
  await fixture.complete(400)

  assert.deepEqual(requests.map(({ phase, bytes, context }) => [phase, bytes, context.seq, context.timeoutMs]), [
    ['latency', undefined, 2, 2500],
    ['latency', undefined, 3, 2500],
    ['latency', undefined, 4, 2500],
    ['download', 64 * KIB, 5, 3000],
    ['download', 768 * KIB, 6, 8000],
    ['upload', 32 * KIB, 7, 3000],
    ['upload', 384 * KIB, 8, 8000],
  ])
  assert.ok(requests.every(request => request.channelId === 'measure-v1' && request.context.roundId === 'round-1'))
  const [checkingConnection, ...readings] = states.filter(state => state.status === 'running')
  assert.equal(checkingConnection.phase, 'connecting')
  assert.equal(checkingConnection.checkingConnection, true)
  const expectedReadings = [
    ['connecting', null],
    ['latency', null],
    ['latency', 62],
    ['latency', 31],
    ['latency', 25],
    ['download', null],
    ['download', 5.24288],
    ['download', 17.03936],
    ['upload', null],
    ['upload', 2.62144],
    ['upload', 6.815744],
  ] as const
  assert.equal(readings.length, expectedReadings.length)
  for (const [index, [phase, reading]] of expectedReadings.entries()) {
    assert.equal(readings[index].phase, phase)
    assert.equal(readings[index].checkingConnection, undefined)
    if (reading === null) {
      assert.equal(readings[index].reading, null)
    }
    else {
      assertClose(readings[index].reading, reading)
    }
  }
  const terminal = await outcome
  assert.equal(terminal.status, 'succeeded')
  const { downloadMbps, uploadMbps, ...record } = terminal.result
  assert.deepEqual(record, {
    id: 'round-1',
    channelId: 'measure-v1',
    nodeId: 'node-default',
    nodeLabel: '测试节点',
    methodId: 'measure-v1-wifi',
    latencyMs: 25,
    completedAt: CALENDAR_MS + 1018,
    networkType: 'wifi',
  })
  assertClose(downloadMbps, 17.03936)
  assertClose(uploadMbps, 6.815744)
  testSession.cancel()
  testSession.onAppHide()
  fixture.connectionChange('offline')
  assert.equal(testSession.getState(), terminal)
  assert.deepEqual(results, [terminal.result])
  fixture.assertClean()

  const retry = testSession.start()
  await flush()
  assert.equal(requests.at(-1)?.channelId, 'measure-v2')
  assert.equal(requests.at(-1)?.context.roundId, 'round-2')
  testSession.cancel()
  assert.equal((await retry).status, 'stopped')
})

test('速率按字节总量和耗时总量计算，保留十进制原始精度', () => {
  assert.ok(Math.abs(throughputMbps([
    { bytes: 65536, elapsedMs: 100 },
    { bytes: 131072, elapsedMs: 300 },
  ]) - 3.93216) < 1e-12)
  assert.ok(Math.abs(throughputMbps([{ bytes: 32768, elapsedMs: 100 }]) - 2.62144) < 1e-12)
})

test('正式延迟取三次往返的最小值，无效计时或空样本不产出读数', () => {
  // 中位数会得到 31、末样本会得到 25；只有取最小能选到 19。
  assert.equal(latencyMin([{ elapsedMs: 62 }, { elapsedMs: 19 }, { elapsedMs: 31 }]), 19)
  assert.equal(latencyMin([{ elapsedMs: 0 }, { elapsedMs: 0 }]), 0)
  for (const samples of [
    [],
    [{ elapsedMs: -1 }],
    [{ elapsedMs: Number.NaN }],
    [{ elapsedMs: Number.POSITIVE_INFINITY }],
  ]) {
    assert.throws(() => latencyMin(samples), { kind: 'timing' })
  }
})

test('快速样本按网络档封顶，慢速样本使用协议最小档', async () => {
  for (const type of ['wifi', '2g', '3g', '4g', '5g', 'unknown'] as const) {
    const fixture = setup({ type })
    const outcome = fixture.testSession.start()
    await flush()
    for (const elapsed of [0, 0, 0, 1, 100, 1, 100]) {
      await fixture.complete(elapsed)
    }
    const terminal = await outcome
    assert.equal(terminal.status, 'succeeded')
    assert.equal(terminal.result.latencyMs, 0)
    assert.equal(terminal.result.networkType, type)
    const download = (type === 'wifi' ? 8 : 2) * MIB
    const upload = (type === 'wifi' ? 4 : 1) * MIB
    assert.equal(fixture.requests[4].bytes, download)
    assert.equal(fixture.requests[6].bytes, upload)
    assert.deepEqual(getSpeedTestTrafficLimits(type), { downloadBytes: download + 64 * KIB, uploadBytes: upload + 32 * KIB })
    fixture.assertClean()
  }

  const fixture = setup()
  const outcome = fixture.testSession.start()
  await flush()
  for (const elapsed of [1, 1, 1, 2900, 100, 2999, 100]) {
    await fixture.complete(elapsed)
  }
  assert.equal(fixture.requests[4].bytes, 64 * KIB)
  assert.equal(fixture.requests[6].bytes, 32 * KIB)
  assert.equal((await outcome).status, 'succeeded')
  fixture.assertClean()
})

test('网络快照至多等一秒，迟到和读取失败均按未知网络处理', async () => {
  const snapshot = deferred<ConnectionType>()
  const fixture = setup({ readConnection: () => snapshot.promise })
  const outcome = fixture.testSession.start()
  fixture.clock.advanceTo(999)
  await flush()
  assert.equal(fixture.requests.length, 0)
  fixture.clock.advanceTo(1000)
  await flush()
  assert.equal(fixture.requests.length, 1)
  snapshot.resolve('offline')
  for (const elapsed of [0, 0, 0, 1, 100, 1, 100]) {
    await fixture.complete(elapsed)
  }
  const terminal = await outcome
  assert.equal(terminal.status, 'succeeded')
  assert.equal(terminal.result.networkType, 'unknown')
  assert.equal(fixture.requests[4].bytes, 2 * MIB)
  assert.equal(fixture.requests[6].bytes, MIB)
  fixture.assertClean()

  const rejected = setup({ readConnection: () => Promise.reject(new Error('读取失败')) })
  const retry = rejected.testSession.start()
  await flush()
  for (const elapsed of [0, 0, 0, 1, 100, 1, 100]) {
    await rejected.complete(elapsed)
  }
  const fallback = await retry
  assert.equal(fallback.status, 'succeeded')
  assert.equal(fallback.result.networkType, 'unknown')
  rejected.assertClean()
})

test('离线快照和缺少配置在发起任何请求前反馈终态', async () => {
  const offline = setup({ type: 'offline' })
  offline.setChannel(null)
  assert.deepEqual(await offline.testSession.start(), { status: 'stopped', roundId: 'round-1', reason: 'offline', completed: {} })
  assert.equal(offline.requests.length, 0)
  offline.assertClean()

  const missing = setup({ lookupEgress: () => assert.fail('没有适用节点时不查询出口') })
  missing.setChannel(null)
  assert.deepEqual(await missing.testSession.start(), { status: 'stopped', roundId: 'round-1', reason: 'no-node', completed: {} })
  assert.equal(missing.requests.length, 0)
  assert.equal(missing.probes.length, 0)
  missing.assertClean()

  const failed = setup({
    readCandidates() {
      throw new Error('清单读取失败')
    },
    lookupEgress: () => assert.fail('清单读取失败时不查询出口'),
  })
  assert.deepEqual(await failed.testSession.start(), { status: 'stopped', roundId: 'round-1', reason: 'unconfigured', completed: {} })
  assert.deepEqual(failed.states.map(state => state.status === 'running' ? state.checkingConnection : state.status), [true, 'stopped'])
  assert.equal(failed.requests.length, 0)
  assert.equal(failed.probes.length, 0)
  failed.assertClean()
})

test('候选按本省、陆地邻省、其他及组内同网排序，归属字段独立降级', () => {
  const candidates = applicableCandidates(catalog([
    { id: 'remote-same', province: '44', carrier: 'telecom' },
    { id: 'local-other', province: '32', carrier: 'mobile' },
    { id: 'neighbor-other', province: '37', carrier: 'cernet' },
    { id: 'neighbor-same', province: '31', carrier: 'telecom' },
    { id: 'local-same', province: '32', carrier: 'telecom' },
    { id: 'remote-other', province: '53', carrier: 'unicom' },
    { id: 'wifi-only', province: '32', carrier: 'telecom', wifiOnly: true },
  ])(id => ({
    id,
    ping: () => assert.fail('排序无需请求'),
    download: () => assert.fail('排序无需请求'),
    upload: () => assert.fail('排序无需请求'),
  })), 'unknown')
  const ranked = (hint: EgressHint) => rankCandidates(candidates, hint).map(({ nodeId, priority }) => [nodeId, priority])

  assert.deepEqual(ranked({ province: '32', carrier: 'telecom' }), [
    ['local-same', 0],
    ['local-other', 1],
    ['neighbor-same', 2],
    ['neighbor-other', 3],
  ])
  assert.deepEqual(ranked({ province: '32', carrier: null }), [
    ['local-other', 0],
    ['local-same', 0],
    ['neighbor-other', 2],
    ['neighbor-same', 2],
  ])
  assert.deepEqual(ranked({ province: null, carrier: 'telecom' }), [
    ['remote-same', 0],
    ['neighbor-same', 0],
    ['local-same', 0],
    ['local-other', 1],
  ])
  assert.deepEqual(ranked({ province: null, carrier: null }), [
    ['remote-same', 0],
    ['local-other', 0],
    ['neighbor-other', 0],
    ['neighbor-same', 0],
  ])
  assert.deepEqual(ranked({ province: '46', carrier: 'telecom' }), [
    ['remote-same', 4],
    ['neighbor-same', 4],
    ['local-same', 4],
    ['local-other', 5],
  ])
})

test('点击时固定清单，读取连接后查询一次出口，按档位探测并锁定优先组节点', async () => {
  const connection = deferred<ConnectionType>()
  const lookup = lookupFixture()
  const read = catalog([
    { id: 'wifi-only', province: '32', carrier: 'telecom', wifiOnly: true },
    { id: 'nearby', province: '31', carrier: 'telecom' },
    { id: 'cross-carrier', province: '32', carrier: 'unicom' },
    { id: 'preferred', province: '32', carrier: 'telecom' },
  ])
  const calls: string[] = []
  let mutateManifest!: () => void
  const fixture = setup({
    readConnection: () => {
      calls.push('connection')
      return connection.promise
    },
    lookupEgress: lookup.lookup,
    manualProbes: true,
    readCandidates(channelFor) {
      calls.push('manifest')
      const candidates = read(channelFor)
      mutateManifest = () => {
        const preferred = candidates[3]
        preferred.label = '替换节点'
        preferred.profiles.conservative!.methodId = '替换口径'
        preferred.profiles.conservative!.channel = channelFor('replacement')
        candidates.reverse()
      }
      return candidates
    },
  })
  const outcome = fixture.testSession.start()
  assert.deepEqual(calls, ['manifest', 'connection'])
  assert.equal(fixture.connectionListeners.size, 1)
  assert.equal(fixture.probes.length, 0)
  assert.equal(lookup.calls.length, 0)
  mutateManifest()
  connection.resolve('4g')
  await flush()
  assert.deepEqual(lookup.calls, [{ roundId: 'round-1', seq: 1, timeoutMs: 1200 }])
  assert.equal(fixture.testSession.start(), outcome)
  lookup.hint.resolve({ province: '32', carrier: 'telecom' })
  await flush()
  assert.deepEqual(fixture.probes.map(probe => [probe.channelId, probe.context.seq, probe.context.timeoutMs]), [
    ['preferred', 2, 1200],
    ['cross-carrier', 3, 1200],
  ])
  fixture.probes[1].resolve({ elapsedMs: 1 })
  await flush()
  assert.equal(fixture.requests.length, 0)
  fixture.probes[0].resolve({ elapsedMs: 100 })
  await flush()
  for (const elapsed of [62, 31, 25, 100, 300, 100, 400]) {
    await fixture.complete(elapsed)
  }
  assert.equal(fixture.probes.length, 2)
  assert.equal(lookup.aborts, 0)
  assert.equal(fixture.requests[0].context.seq, 4)
  assert.ok(fixture.requests.every(request => request.channelId === 'preferred'))
  const terminal = await outcome
  assert.equal(terminal.status, 'succeeded')
  assert.equal(terminal.result.nodeId, 'preferred')
  assert.equal(terminal.result.nodeLabel, '节点 preferred')
  assert.equal(terminal.result.methodId, 'preferred-conservative')
  assert.equal(terminal.result.latencyMs, 25)
  assert.equal(terminal.result.networkType, '4g')
  fixture.assertClean()
})

test('出口超时或失败继续按清单探测，组内按完整 RTT 和稳定节点 ID 决胜', async () => {
  for (const mode of ['timeout', 'rejected', 'disabled'] as const) {
    const lookup = lookupFixture()
    const fixture = setup({
      lookupEgress: mode === 'disabled' ? undefined : lookup.lookup,
      manualProbes: true,
      readCandidates: catalog([
        { id: 'z', province: '31', carrier: 'telecom' },
        { id: 'a', province: '44', carrier: 'unicom' },
        { id: 'other', province: '31', carrier: 'telecom' },
      ]),
    })
    const outcome = fixture.testSession.start()
    await flush()
    if (mode === 'timeout') {
      fixture.clock.advanceTo(1199)
      assert.equal(fixture.probes.length, 0)
      fixture.clock.advanceTo(1200)
      assert.equal(lookup.aborts, 1)
      lookup.hint.resolve({ province: '31', carrier: 'telecom' })
    }
    if (mode === 'rejected') {
      lookup.hint.reject({ kind: 'http' })
    }
    await flush()
    assert.deepEqual(fixture.probes.map(probe => probe.channelId), ['z', 'a'])
    assert.equal(lookup.calls.length, mode === 'disabled' ? 0 : 1)
    assert.equal(lookup.aborts, Number(mode === 'timeout'))
    const zRTT = mode === 'rejected' ? 1 : 10
    fixture.probes[1].resolve({ elapsedMs: 10 })
    await flush()
    assert.equal(fixture.requests.length, 0)
    fixture.probes[0].resolve({ elapsedMs: zRTT })
    await flush()
    assert.equal(fixture.requests[0].channelId, zRTT < 10 ? 'z' : 'a')
    fixture.requests[0].reject({ kind: 'http' })
    assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'http', completed: {} })
    assert.equal(fixture.probes.length, 2)
    fixture.assertClean()
  }
})

test('探测最多两个并发、四个唯一节点，第四席保留最优的下一组', async () => {
  const fixture = setup({
    lookupEgress: () => ({ promise: Promise.resolve({ province: '32', carrier: 'telecom' }), abort() {} }),
    manualProbes: true,
    readCandidates: catalog([
      { id: 'a', province: '32', carrier: 'telecom' },
      { id: 'a', province: '32', carrier: 'telecom' },
      { id: 'neighbor', province: '31', carrier: 'telecom' },
      { id: 'b', province: '32', carrier: 'telecom' },
      { id: 'c', province: '32', carrier: 'telecom' },
      { id: 'd', province: '32', carrier: 'telecom' },
      { id: 'different-carrier', province: '32', carrier: 'unicom' },
    ]),
  })
  const outcome = fixture.testSession.start()
  await flush()
  assert.deepEqual(fixture.probes.map(probe => probe.channelId), ['a', 'b'])
  fixture.probes[0].reject({ kind: 'http' })
  fixture.clock.advanceTo(1199)
  await flush()
  assert.equal(fixture.probes.length, 2)
  fixture.clock.advanceTo(1200)
  await flush()
  assert.deepEqual(fixture.probes.map(probe => probe.channelId), ['a', 'b', 'c', 'different-carrier'])
  assert.deepEqual(fixture.probes.map(probe => probe.context.seq), [2, 3, 4, 5])
  fixture.probes[1].resolve({ elapsedMs: 1 })
  fixture.probes[2].resolve({ elapsedMs: Number.NaN })
  fixture.probes[3].reject({ kind: 'protocol' })
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'no-node', completed: {} })
  assert.deepEqual(fixture.probes.map(probe => probe.aborts), [0, 1, 0, 0])
  assert.equal(fixture.requests.length, 0)
  fixture.assertClean()
})

test('探测总窗在三秒结束，保留窗内成功并排除恰在截止回调的探测', async () => {
  for (const earlierSuccess of [false, true]) {
    const fixture = setup({
      manualProbes: true,
      readCandidates: catalog([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]),
      onRequest: (request) => {
        if (request.channelId === 'a') {
          fixture.clock.elapse(1000)
        }
      },
    })
    const outcome = fixture.testSession.start()
    await flush()
    assert.deepEqual(fixture.probes.map(probe => probe.context.timeoutMs), [1200, 1200])
    fixture.clock.advanceTo(2200)
    await flush()
    assert.deepEqual(fixture.probes.map(probe => probe.context.timeoutMs), [1200, 1200, 800, 800])
    fixture.clock.advanceTo(2999)
    if (earlierSuccess) {
      fixture.probes[3].resolve({ elapsedMs: 799 })
      await flush()
    }
    assert.equal(fixture.requests.length, 0)
    fixture.clock.elapse(1)
    fixture.probes[2].resolve({ elapsedMs: 800 })
    await flush()
    fixture.clock.advanceTo(3000)
    await flush()
    assert.deepEqual(fixture.probes.map(probe => probe.aborts), [1, 1, 1, Number(!earlierSuccess)])
    if (earlierSuccess) {
      assert.equal(fixture.requests[0].channelId, 'd')
      fixture.testSession.cancel()
    }
    else {
      assert.equal(fixture.requests.length, 0)
    }
    const terminal = await outcome
    assert.equal(terminal.status, 'stopped')
    assert.equal(terminal.reason, earlierSuccess ? 'cancelled' : 'no-node')
    fixture.assertClean()
  }
})

test('不可用档位直接返回无节点，跳过出口查询和探测', async () => {
  const lookup = lookupFixture()
  const fixture = setup({
    type: 'unknown',
    lookupEgress: lookup.lookup,
    readCandidates: catalog([{ id: 'wifi-only', wifiOnly: true }]),
  })
  assert.deepEqual(await fixture.testSession.start(), { status: 'stopped', roundId: 'round-1', reason: 'no-node', completed: {} })
  assert.equal(lookup.calls.length, 0)
  assert.equal(fixture.probes.length, 0)
  fixture.assertClean()
})

test('切网中止出口查询，旧轮迟到归属无法影响已开始的重试', async () => {
  const firstLookup = lookupFixture()
  const retryLookup = lookupFixture()
  const fixture = setup({
    lookupEgress: context => (context.roundId === 'round-1' ? firstLookup : retryLookup).lookup(context),
    manualProbes: true,
    readCandidates: catalog([
      { id: 'a', province: '31', carrier: 'unicom' },
      { id: 'b', province: '31', carrier: 'telecom' },
      { id: 'c', province: '44', carrier: 'mobile' },
    ]),
  })
  const first = fixture.testSession.start()
  await flush()
  fixture.connectionChange('wifi')
  assert.deepEqual(await first, { status: 'stopped', roundId: 'round-1', reason: 'network-changed', completed: {} })
  assert.equal(firstLookup.aborts, 1)
  fixture.assertClean()

  const retry = fixture.testSession.start()
  await flush()
  firstLookup.hint.resolve({ province: '31', carrier: 'telecom' })
  await flush()
  assert.equal(fixture.probes.length, 0)
  retryLookup.hint.resolve({ province: '44', carrier: 'mobile' })
  await flush()
  assert.deepEqual(fixture.probes.map(probe => [probe.channelId, probe.context.roundId]), [['c', 'round-2'], ['a', 'round-2']])
  fixture.testSession.cancel()
  assert.deepEqual(await retry, { status: 'stopped', roundId: 'round-2', reason: 'cancelled', completed: {} })
  fixture.assertClean()
})

test('取消、断网、切网和后台均封存探测，先清理定时器和订阅再中止两个句柄', async () => {
  const cases = [
    { reason: 'cancelled', interrupt: (fixture: Fixture) => fixture.testSession.cancel() },
    { reason: 'offline', interrupt: (fixture: Fixture) => fixture.connectionChange('offline') },
    { reason: 'network-changed', interrupt: (fixture: Fixture) => fixture.connectionChange('wifi') },
    { reason: 'background', interrupt: (fixture: Fixture) => fixture.testSession.onAppHide() },
  ]
  for (const { reason, interrupt } of cases) {
    const abortStates: SpeedTestState[] = []
    const cleanupAtAbort: number[][] = []
    const fixture = setup({
      manualProbes: true,
      readCandidates: catalog([{ id: 'first' }, { id: 'second' }, { id: 'remaining' }]),
      onAbort() {
        abortStates.push(fixture.testSession.getState())
        cleanupAtAbort.push([fixture.clock.timerCount, fixture.connectionListeners.size])
      },
    })
    const outcome = fixture.testSession.start()
    await flush()
    const [first, second] = fixture.probes
    first.resolve({ elapsedMs: 1 })
    interrupt(fixture)
    const terminal = await outcome
    assert.deepEqual(terminal, { status: 'stopped', roundId: 'round-1', reason, completed: {} })
    assert.deepEqual([first.aborts, second.aborts], [1, 1])
    assert.deepEqual(abortStates, [terminal, terminal])
    assert.deepEqual(cleanupAtAbort, [[0, 0], [0, 0]])
    fixture.assertClean()

    const retry = fixture.testSession.start()
    second.reject({ kind: 'http' })
    await flush()
    assert.deepEqual(fixture.probes.map(probe => probe.context.roundId), ['round-1', 'round-1', 'round-2', 'round-2'])
    assert.equal(fixture.requests.length, 0)
    assert.equal(fixture.results.length, 0)
    fixture.testSession.cancel()
    await retry
    fixture.assertClean()
  }
})

test('取消、断网、连接变化或后台封存终态并中止活动请求', async () => {
  const cases = [
    { reason: 'cancelled', interrupt: (fixture: Fixture) => fixture.testSession.cancel() },
    { reason: 'offline', interrupt: (fixture: Fixture) => fixture.connectionChange('offline') },
    { reason: 'network-changed', interrupt: (fixture: Fixture) => fixture.connectionChange('4g') },
    { reason: 'network-changed', interrupt: (fixture: Fixture) => fixture.connectionChange('wifi') },
    { reason: 'background', interrupt: (fixture: Fixture) => fixture.testSession.onAppHide() },
  ]
  for (const { reason, interrupt } of cases) {
    const fixture = setup()
    const outcome = fixture.testSession.start()
    await reachUpload(fixture)
    await fixture.complete(100)
    interrupt(fixture)
    const terminal = await outcome
    assert.equal(terminal.status, 'stopped')
    assert.equal(terminal.roundId, 'round-1')
    assert.equal(terminal.reason, reason)
    assert.equal(terminal.completed.latencyMs, 25)
    assert.equal(terminal.completed.uploadMbps, undefined)
    assertClose(terminal.completed.downloadMbps, 17.03936)
    assert.equal(fixture.requests[6].aborts, 1)
    assert.equal(fixture.results.length, 0)
    fixture.assertClean()
  }
})

test('建立连接期间也可中断，随后到达的连接快照无法发起请求', async () => {
  const snapshot = deferred<ConnectionType>()
  const fixture = setup({ readConnection: () => snapshot.promise })
  const outcome = fixture.testSession.start()
  fixture.connectionChange('offline')
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'offline', completed: {} })
  snapshot.resolve('wifi')
  await flush()
  assert.equal(fixture.requests.length, 0)
  fixture.assertClean()
})

test('同步连接变化先于订阅返回时也会解绑并终止', async () => {
  let unsubscribeCount = 0
  const fixture = setup({
    subscribeConnection(listener) {
      listener('offline')
      return () => {
        unsubscribeCount++
      }
    },
  })
  const terminal = await fixture.testSession.start()
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'offline')
  assert.equal(unsubscribeCount, 1)
  assert.equal(fixture.requests.length, 0)
  fixture.assertClean()
})

test('打开请求期间同步中断仍会中止随后返回的请求句柄', async () => {
  const fixture = setup({ manualProbes: true, onRequest: () => fixture.testSession.onAppHide() })
  const terminal = await fixture.testSession.start()
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'background')
  assert.equal(fixture.probes[0].aborts, 1)
  fixture.probes[0].reject({ kind: 'aborted' })
  await flush()
  fixture.assertClean()
})

test('终态订阅者立即重试时，旧网络监听和迟到请求都无法改变新轮', async () => {
  const fixture = setup()
  const { testSession } = fixture
  const first = testSession.start()
  await reachUpload(fixture)
  await fixture.complete(100)
  const late = fixture.requests[6]
  const formerConnectionListener = [...fixture.connectionListeners][0]
  let retry: ReturnType<typeof testSession.start> | undefined
  const unsubscribe = testSession.subscribe((state) => {
    if (state.status === 'stopped' && state.roundId === 'round-1') {
      retry = testSession.start()
    }
  })
  late.resolve({ elapsedMs: 1, bytes: late.bytes! })
  testSession.cancel()
  assert.equal((await first).status, 'stopped')
  assert.ok(retry)
  await flush()
  formerConnectionListener('offline')
  assert.deepEqual(testSession.getState(), {
    status: 'running',
    roundId: 'round-2',
    phase: 'latency',
    reading: null,
    completed: {},
  })
  assert.equal(fixture.requests[7].context.seq, 2)
  assert.equal(fixture.results.length, 0)
  unsubscribe()
  testSession.cancel()
  assert.equal((await retry).status, 'stopped')
  fixture.assertClean()
})

test('可解绑页面订阅并从另一处读取同一活动轮', async () => {
  const fixture = setup()
  const firstPage: SpeedTestState[] = []
  const leavePage = fixture.testSession.subscribe(state => firstPage.push(state))
  const outcome = fixture.testSession.start()
  await flush()
  leavePage()
  const stateAtReturn = fixture.testSession.getState()
  const secondPage: SpeedTestState[] = []
  const leaveSecond = fixture.testSession.subscribe(state => secondPage.push(state))
  assert.equal(fixture.testSession.start(), outcome)
  await fixture.complete(20)
  assert.equal(stateAtReturn.status, 'running')
  assert.equal(stateAtReturn.phase, 'latency')
  assert.deepEqual(firstPage.map(state => state.status === 'running' && [state.phase, state.checkingConnection]), [
    ['connecting', true],
    ['connecting', undefined],
    ['latency', undefined],
  ])
  assert.equal(secondPage.length, 1)
  leaveSecond()
  fixture.testSession.cancel()
  await outcome
  fixture.assertClean()
})

test('适配失败保留终态原因，探针完成无法替代正式样本', async () => {
  for (const kind of ['timeout', 'aborted', 'network', 'http', 'protocol', 'unconfigured'] satisfies SpeedTestChannelFailureKind[]) {
    const fixture = setup()
    const outcome = fixture.testSession.start()
    await flush()
    for (const elapsed of [1, 1, 1, 100]) {
      await fixture.complete(elapsed)
    }
    fixture.requests[4].reject({ kind })
    assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: kind, completed: { latencyMs: 1 } })
    assert.equal(fixture.requests.length, 5)
    assert.equal(fixture.results.length, 0)
    fixture.assertClean()
  }
})

test('下载和上传拒绝不符的有效字节与非正有限吞吐', async () => {
  for (const phase of ['download', 'upload'] as const) {
    for (const sample of [
      { reason: 'protocol', elapsedMs: 10, bytes: 0 },
      { reason: 'protocol', elapsedMs: 10, bytes: 1 },
      { reason: 'protocol', elapsedMs: 10, bytes: Number.MAX_SAFE_INTEGER },
      { reason: 'timing', elapsedMs: 0 },
      { reason: 'timing', elapsedMs: -1 },
      { reason: 'timing', elapsedMs: Number.NaN },
      { reason: 'timing', elapsedMs: Infinity },
      { reason: 'timing', elapsedMs: Number.MIN_VALUE },
    ]) {
      const fixture = setup()
      const outcome = fixture.testSession.start()
      await flush()
      for (const elapsed of phase === 'download' ? [1, 1, 1] : [1, 1, 1, 100, 100]) {
        await fixture.complete(elapsed)
      }
      const request = fixture.requests.at(-1)!
      assert.equal(request.phase, phase)
      request.resolve({ elapsedMs: sample.elapsedMs, bytes: sample.bytes ?? request.bytes! })
      const terminal = await outcome
      assert.equal(terminal.status, 'stopped')
      assert.equal(terminal.reason, sample.reason)
      assert.equal(fixture.results.length, 0)
      fixture.assertClean()
    }
  }
})

test('延迟回调计时无效或轮次时钟回拨均以计时失败结束', async () => {
  for (const elapsedMs of [-1, Number.NaN, Infinity]) {
    const fixture = setup()
    const outcome = fixture.testSession.start()
    await flush()
    fixture.requests[0].resolve({ elapsedMs })
    const terminal = await outcome
    assert.equal(terminal.status, 'stopped')
    assert.equal(terminal.reason, 'timing')
    fixture.assertClean()
  }

  const fixture = setup()
  const outcome = fixture.testSession.start()
  await flush()
  await fixture.complete(30)
  fixture.clock.elapse(-1)
  fixture.requests[1].resolve({ elapsedMs: 0 })
  const terminal = await outcome
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'timing')
  fixture.assertClean()
})

test('单个请求达到阶段上限时终止，即使请求句柄一直不结算', async () => {
  const fixture = setup()
  const outcome = fixture.testSession.start()
  await flush()
  fixture.clock.advanceTo(2499)
  assert.equal(fixture.testSession.getState().status, 'running')
  fixture.clock.advanceTo(2500)
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'timeout', completed: {} })
  assert.equal(fixture.requests[0].aborts, 1)
  fixture.assertClean()
})

test('从点击到三十秒包含读取、查询和两批探测，裁切最后一个正式样本', async () => {
  const connection = deferred<ConnectionType>()
  const lookup = lookupFixture()
  const fixture = setup({
    readConnection: () => connection.promise,
    lookupEgress: lookup.lookup,
    manualProbes: true,
    readCandidates: catalog([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'unused' }]),
  })
  const outcome = fixture.testSession.start()
  fixture.clock.advanceTo(900)
  connection.resolve('wifi')
  await flush()
  fixture.clock.advanceTo(2000)
  lookup.hint.resolve({ province: null, carrier: null })
  await flush()
  fixture.clock.advanceTo(3200)
  await flush()
  fixture.clock.advanceTo(4300)
  fixture.probes[2].resolve({ elapsedMs: 1100 })
  fixture.probes[3].reject({ kind: 'protocol' })
  await flush()

  for (const elapsed of [1900, 1900, 1900, 2950, 7950, 2950]) {
    await fixture.complete(elapsed)
  }
  assert.equal(fixture.clock.now(), 23850)
  assert.equal(fixture.requests[6].context.timeoutMs, 6150)
  assert.equal(fixture.requests[6].context.seq, 12)
  assert.equal(lookup.calls.length + fixture.probes.length + fixture.requests.length, 12)
  assert.ok(fixture.requests.every(request => request.channelId === 'c'))
  fixture.clock.advanceTo(29999)
  assert.equal(fixture.testSession.getState().status, 'running')
  fixture.clock.advanceTo(30000)
  const terminal = await outcome
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'timeout')
  assert.equal(fixture.requests[6].aborts, 1)
  assert.equal(fixture.results.length, 0)
  fixture.assertClean()
})

test('探测裁切至整轮截止，三十秒同时中止两个未结算句柄', async () => {
  let unsubscriptions = 0
  const fixture = setup({
    subscribeConnection() {
      fixture.clock.elapse(29000)
      return () => {
        unsubscriptions++
      }
    },
    manualProbes: true,
    readCandidates: catalog([{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
  })
  const outcome = fixture.testSession.start()
  await flush()
  assert.deepEqual(fixture.probes.map(probe => probe.context.timeoutMs), [1000, 1000])
  fixture.clock.advanceTo(30000)
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'timeout', completed: {} })
  assert.deepEqual(fixture.probes.map(probe => probe.aborts), [1, 1])
  assert.equal(unsubscriptions, 1)
  assert.equal(fixture.requests.length, 0)
  fixture.assertClean()
})

async function reachFinalRequest(fixture: Fixture): Promise<void> {
  const leave = fixture.testSession.subscribe((state) => {
    if (state.status === 'running' && state.phase === 'upload' && state.reading !== null) {
      fixture.clock.elapse(2200)
      leave()
    }
  })
  fixture.clock.advanceTo(900)
  await flush()
  for (const elapsed of [1900, 1900, 1900, 2900, 7900, 2900]) {
    await fixture.complete(elapsed)
  }
  assert.equal(fixture.clock.now(), 22500)
  assert.equal(fixture.requests[6].context.timeoutMs, 7500)
}

test('30 秒截止优先于迟到成功，29.999 秒可完成且最终样本超时按剩余时间裁切', async () => {
  for (const at of [29999, 30000, 31000]) {
    const snapshot = deferred<ConnectionType>()
    const fixture = setup({ readConnection: () => snapshot.promise })
    const outcome = fixture.testSession.start()
    snapshot.resolve('wifi')
    await reachFinalRequest(fixture)
    fixture.clock.elapse(at - fixture.clock.now())
    const last = fixture.requests[6]
    last.resolve({ elapsedMs: 7400, bytes: last.bytes! })
    const terminal = await outcome
    if (at < 30000) {
      assert.equal(terminal.status, 'succeeded')
      assert.equal(fixture.results.length, 1)
    }
    else {
      assert.equal(terminal.status, 'stopped')
      assert.equal(terminal.reason, 'timeout')
      assert.equal(fixture.results.length, 0)
      assert.equal(last.aborts, 1)
    }
    fixture.assertClean()
  }
})

test('阶段切换前达到截止时不发起后续请求或转入已完成指标', async () => {
  const fixture = setup()
  const outcome = fixture.testSession.start()
  const leave = fixture.testSession.subscribe((state) => {
    if (state.status === 'running' && state.phase === 'latency' && state.reading === 25) {
      fixture.clock.elapse(30000 - fixture.clock.now())
      leave()
    }
  })
  await flush()
  for (const elapsed of [62, 31, 25]) {
    await fixture.complete(elapsed)
  }
  assert.equal(fixture.requests.length, 3)
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'timeout', completed: {} })
  assert.equal(fixture.results.length, 0)
  fixture.assertClean()
})

test('30 秒整轮定时器中止最后一个未结算请求', async () => {
  const fixture = setup()
  const outcome = fixture.testSession.start()
  await reachFinalRequest(fixture)
  fixture.clock.advanceTo(29999)
  assert.equal(fixture.testSession.getState().status, 'running')
  fixture.clock.advanceTo(30000)
  const terminal = await outcome
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'timeout')
  assert.equal(fixture.requests[6].aborts, 1)
  fixture.assertClean()
})
