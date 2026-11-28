import type {
  ConnectionType,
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
import { createSpeedTest, getSpeedTestTrafficLimits } from '../../src/features/speed-test/index.ts'
import { throughputMbps } from '../../src/features/speed-test/measurement.ts'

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

type Phase = 'latency' | 'download' | 'upload'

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
  subscribeConnection?: SpeedTestDependencies['subscribeConnection']
  onSuccess?: SpeedTestDependencies['onSuccess']
  onRequest?: (record: RequestRecord) => void
} = {}) {
  const clock = createClock()
  const requests: RequestRecord[] = []
  const results: SpeedTestResult[] = []
  const states: SpeedTestState[] = []
  const connectionListeners = new Set<(type: ConnectionType) => void>()
  let round = 0
  let channelId: string | null = 'measure-v1'
  let channelOpens = 0

  function channelFor(id: string): SpeedTestChannel {
    function send<T extends SpeedTestLatencySample>(
      phase: Phase,
      context: SpeedTestRequestContext,
      bytes?: number,
    ): SpeedTestRequest<T> {
      assert.equal(requests.some(request => !request.ended), false)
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
      requests.push(record)
      options.onRequest?.(record)
      return {
        promise: sample.promise as Promise<T>,
        abort() {
          record.aborts++
          record.ended = true
        },
      }
    }

    return {
      id,
      ping: context => send('latency', context),
      download: (bytes, context) => send('download', context, bytes),
      upload: (bytes, context) => send('upload', context, bytes),
    }
  }

  const testSession = createSpeedTest({
    clock,
    createRoundId: () => `round-${++round}`,
    openChannel() {
      channelOpens++
      return channelId === null ? null : channelFor(channelId)
    },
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
  testSession.subscribe(state => states.push(state))

  return {
    testSession,
    requests,
    results,
    states,
    clock,
    connectionListeners,
    get channelOpens() { return channelOpens },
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

async function reachUpload(fixture: Fixture): Promise<void> {
  await flush()
  for (const elapsed of [62, 0, 25, 100, 300]) {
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
  assert.equal(fixture.channelOpens, 1)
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
    ['latency', undefined, 1, 2000],
    ['latency', undefined, 2, 2000],
    ['latency', undefined, 3, 2000],
    ['download', 64 * KIB, 4, 3000],
    ['download', 768 * KIB, 5, 8000],
    ['upload', 32 * KIB, 6, 3000],
    ['upload', 384 * KIB, 7, 8000],
  ])
  assert.ok(requests.every(request => request.channelId === 'measure-v1' && request.context.roundId === 'round-1'))
  const readings = states.filter(state => state.status === 'running')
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
    latencyMs: 25,
    completedAt: CALENDAR_MS + 987,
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

  const missing = setup()
  missing.setChannel(null)
  assert.deepEqual(await missing.testSession.start(), { status: 'stopped', roundId: 'round-1', reason: 'unconfigured', completed: {} })
  assert.equal(missing.requests.length, 0)
  missing.assertClean()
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
  const fixture = setup({ onRequest: () => fixture.testSession.onAppHide() })
  const terminal = await fixture.testSession.start()
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.reason, 'background')
  assert.equal(fixture.requests[0].aborts, 1)
  fixture.requests[0].reject({ kind: 'aborted' })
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
  assert.equal(fixture.requests[7].context.seq, 1)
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
  assert.equal(firstPage.length, 2)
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
  fixture.clock.advanceTo(1999)
  assert.equal(fixture.testSession.getState().status, 'running')
  fixture.clock.advanceTo(2000)
  assert.deepEqual(await outcome, { status: 'stopped', roundId: 'round-1', reason: 'timeout', completed: {} })
  assert.equal(fixture.requests[0].aborts, 1)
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
  for (const elapsed of [62, 0, 25]) {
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
