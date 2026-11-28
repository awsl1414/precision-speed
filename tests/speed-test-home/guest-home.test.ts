import type { ConnectionType, SpeedTestCandidate, SpeedTestRequest } from '../../src/features/speed-test/index.ts'
import type { SpeedUnit } from '../../src/features/speed-units/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 沿用项目的 Node 测试运行器，避免增加小程序测试依赖。
import { test } from 'node:test'
import { formatHistoryMetrics } from '../../src/features/history/format.ts'
import { createSpeedHistory } from '../../src/features/history/index.ts'
import { createSpeedTestHome } from '../../src/features/speed-test/home/session.ts'
import { createSpeedTest } from '../../src/features/speed-test/index.ts'
import { createSpeedUnitPreference, formatSpeed } from '../../src/features/speed-units/index.ts'

function fakeGuestRuntime() {
  let stored: unknown
  let storedUnit: SpeedUnit | undefined
  let writeCount = 0
  let writeFails = false
  let activeProbe: Promise<void> | undefined
  let round = 0
  let abortedPings = 0
  let connection: ConnectionType = 'wifi'
  const connectionListeners = new Set<(type: ConnectionType) => void>()

  const history = createSpeedHistory({
    read: () => stored,
    write(records) {
      if (writeFails) {
        throw new Error('本机历史写入失败')
      }
      writeCount++
      stored = records
    },
  })
  const unitStorage = {
    read: () => storedUnit,
    write: (unit: SpeedUnit) => { storedUnit = unit },
  }
  const units = createSpeedUnitPreference(unitStorage)

  function candidate(nodeId: string, province: '31' | '32', carrier: 'telecom' | 'unicom'): SpeedTestCandidate {
    function throughput(bytes: number, mbps: number): SpeedTestRequest<{ bytes: number, elapsedMs: number }> {
      return {
        promise: Promise.resolve({ bytes, elapsedMs: (bytes * 8) / (mbps * 1000) }),
        abort() {},
      }
    }
    const channel = {
      id: `${nodeId}-channel`,
      ping: () => ({
        promise: Promise.resolve(activeProbe).then(() => ({ elapsedMs: 23 })),
        abort: () => { abortedPings++ },
      }),
      download: (bytes: number) => throughput(bytes, 80),
      upload: (bytes: number) => throughput(bytes, 16),
    }
    return { nodeId, label: `${nodeId} 测试节点`, province, carrier, profiles: { wifi: { methodId: 'wifi-v1', channel } } }
  }

  const candidates = [candidate('alternate', '32', 'unicom'), candidate('preferred', '31', 'telecom')]
  const session = createSpeedTest({
    clock: { now: () => 0, calendarNow: () => 1_800_000_000_000 + round, schedule: () => () => {} },
    createRoundId: () => `fixture-${++round}`,
    readCandidates: () => candidates,
    lookupEgress: () => ({ promise: Promise.resolve({ province: '31', carrier: 'telecom' }), abort() {} }),
    readConnection: async () => connection,
    subscribeConnection(listener) {
      connectionListeners.add(listener)
      return () => connectionListeners.delete(listener)
    },
  })

  return {
    home: createSpeedTestHome(session, history),
    history,
    units,
    reloadUnits: () => createSpeedUnitPreference(unitStorage),
    get writeCount() { return writeCount },
    get abortedPings() { return abortedPings },
    blockProbe(promise: Promise<void>) { activeProbe = promise },
    failWrites(fail: boolean) { writeFails = fail },
    connect(type: ConnectionType) {
      connection = type
      for (const notify of connectionListeners) {
        notify(type)
      }
    },
  }
}

async function flushRequests() {
  await new Promise<void>(resolve => setImmediate(resolve))
}

test('游客切页和切换单位保留同一轮，成功时无人订阅也会自动存入历史', async () => {
  const { home, history, units, reloadUnits, blockProbe } = fakeGuestRuntime()
  const probe = Promise.withResolvers<void>()
  blockProbe(probe.promise)
  const states: string[] = []
  const stop = home.subscribe(({ state }) => states.push(state.status))
  const firstAttempt = home.start()
  assert.equal(home.start(), firstAttempt)
  stop()

  units.setUnit('MB/s')
  probe.resolve()
  const outcome = await firstAttempt
  assert.equal(outcome.status, 'succeeded')
  assert.deepEqual(states, ['running'])
  assert.deepEqual(home.getSnapshot(), { state: outcome })
  assert.equal(outcome.result.nodeId, 'preferred')
  assert.equal(outcome.result.methodId, 'wifi-v1')
  assert.equal(outcome.result.latencyMs, 23)
  assert.equal(formatSpeed(outcome.result.downloadMbps, units.getUnit()), '10 MB/s')
  const item = history.getRecord(outcome.result.id)
  assert.equal(item.status, 'ready')
  assert.deepEqual(item.value, outcome.result)
  assert.ok(item.value)
  const metrics = formatHistoryMetrics(item.value, reloadUnits().getUnit())
  assert.equal(metrics.download.value, '10 MB/s')
  assert.equal(metrics.upload.value, '2 MB/s')
  assert.equal(metrics.latency.value, '23 ms')
})

test('删除其他成绩保留当前结果，删除当前成绩后回到待测', async () => {
  const runtime = fakeGuestRuntime()
  const { home, history } = runtime
  const first = await home.start()
  const second = await home.start()
  assert.equal(runtime.writeCount, 2)
  assert.equal(await history.deleteRecord(first.roundId, 'local'), 'deleted')
  assert.deepEqual(home.getSnapshot(), { state: second })
  assert.equal(await history.deleteRecord(second.roundId, 'local'), 'deleted')
  assert.deepEqual(home.getSnapshot(), { state: { status: 'idle' } })
  assert.deepEqual(history.list(), { status: 'ready', value: [] })
})

test('写入失败留在当轮成功结果，再测会清除提示', async () => {
  const { home, history, failWrites } = fakeGuestRuntime()
  failWrites(true)
  const first = await home.start()
  assert.equal(first.status, 'succeeded')
  assert.deepEqual(home.getSnapshot(), { state: first, resultFeedback: { roundId: first.roundId, history: 'failed' } })
  assert.deepEqual(history.list(), { status: 'ready', value: [] })

  failWrites(false)
  const second = home.start()
  const pending = home.getSnapshot()
  assert.deepEqual(pending.display, { state: first, resultFeedback: { roundId: first.roundId, history: 'failed' } })
  assert.equal(pending.resultFeedback, undefined)
  const outcome = await second
  assert.deepEqual(home.getSnapshot(), { state: outcome })
})

test('成功后换到无适用档位的网络，重试从原结果直接更新为无节点', async () => {
  const { home, history, connect } = fakeGuestRuntime()
  const first = await home.start()
  assert.equal(first.status, 'succeeded')
  connect('4g')
  const views: string[] = []
  const stop = home.subscribe((snapshot) => {
    const { state } = snapshot.display ?? snapshot
    views.push(state.status === 'stopped' ? state.reason : state.status)
  })
  const outcome = await home.start()
  stop()
  assert.deepEqual(views, ['succeeded', 'no-node'])
  assert.deepEqual(home.getSnapshot(), { state: outcome })
  assert.deepEqual(history.getRecord(first.roundId), { status: 'ready', value: first.result })
})

test('游客可取消，应用进入后台或检测到切网也会结束该轮', async () => {
  const runtime = fakeGuestRuntime()
  const { home, history, blockProbe, connect } = runtime
  blockProbe(new Promise<void>(() => {}))
  const interrupts = [
    ['cancelled', home.cancel],
    ['background', home.onAppHide],
    ['network-changed', () => connect('4g')],
  ] as const
  for (const [reason, interrupt] of interrupts) {
    const attempt = home.start()
    await flushRequests()
    interrupt()
    const outcome = await attempt
    assert.equal(outcome.status, 'stopped')
    assert.equal(outcome.reason, reason)
    assert.deepEqual(home.getSnapshot(), { state: outcome })
  }
  assert.equal(runtime.abortedPings, 6)
  assert.deepEqual(history.list(), { status: 'ready', value: [] })
})
