import type { MeasurementConnection, PhaseLimits } from '../../src/features/speed-test/candidate-measurement.ts'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestRunningState } from '../../src/features/speed-test/contracts.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { candidate, downloadSource, fakeClock } from '../speed-test-measurement/fixture.ts'

// 运行态仪表盘读数的发布路径：测量层按累计量上报，轮次层按「新样本晚于锚点」换算后写进
// `SpeedTestRunningState.reading`，并用保持期把读数留在仪表盘上。最终读数仍只由方向结算
// 产出，两组断言分开写。
interface Probe {
  readonly identity: RoundIdentity
  done: (reading: CandidateControlReading) => void
}

interface PhaseProbe {
  readonly direction: 'download' | 'upload'
  readonly limits: PhaseLimits
  done: (fact: unknown) => void
}

function rig() {
  const inner = fakeClock(1_000)
  const clock = {
    now: inner.now,
    calendarNow: () => 1_700_000_000_000 + inner.now(),
    schedule: inner.schedule,
    advance: inner.advance,
  }
  const station = candidate()
  const probes: Probe[] = []
  const phases: PhaseProbe[] = []
  const adapter: V1MeasurementAdapter = {
    authorize: () => 'live-fingerprint',
    control({ identity }) {
      let settle!: (reading: CandidateControlReading) => void
      const result = new Promise<CandidateControlReading>(resolve => settle = resolve)
      probes.push({ identity, done: settle })
      return { result, cancel() {} }
    },
    open(): MeasurementConnection {
      const phase = (direction: 'download' | 'upload') => (limits: PhaseLimits) => {
        let settle!: (fact: unknown) => void
        const result = new Promise<unknown>(resolve => settle = resolve)
        phases.push({ direction, limits, done: settle })
        return { result, cancel() {} }
      }
      return { download: phase('download'), upload: phase('upload'), close() {} }
    },
  }
  const batch = { download: downloadSource(), snapshotVersion: 'live-snapshot', measurementRound: 'live-round', deadlineMs: 31_000, candidates: [station] }
  const session = createV1RoundSession({
    clock,
    createRoundId: () => 'live-round',
    readIpHintConsent: () => false,
    readConnection: async () => 'wifi',
    subscribeConnection: () => () => {},
    readCandidates: () => ({ result: Promise.resolve({ kind: 'ready' as const, batch }), cancel() {} }),
    adapterFor: id => id === station.adapterId ? adapter : undefined,
  })
  return { session, probes, phases, advance: inner.advance }
}

type Rig = ReturnType<typeof rig>

function liveReading(r: Rig) {
  const state = r.session.getState()
  return state.status === 'running' ? state.reading : undefined
}

function readings(seen: SpeedTestRunningState[]) {
  return seen.map(state => state.reading)
}

async function startThroughSelection(r: Rig) {
  const seen: SpeedTestRunningState[] = []
  r.session.subscribe((state) => {
    if (state.status === 'running') {
      seen.push(state)
    }
  })
  const handle = r.session.startRound()
  assert.ok(handle)
  await setImmediate()
  const selection = r.probes[0]!
  r.advance(11)
  selection.done({ ...selection.identity, validEnd: true, elapsedMs: 11 })
  await setImmediate()
  return { handle, seen }
}

async function latencySample(r: Rig, index: number, elapsedMs: number) {
  const probe = r.probes[index]!
  r.advance(elapsedMs)
  probe.done({ ...probe.identity, validEnd: true, elapsedMs })
  await setImmediate()
}

// 走完选点与三次延迟采样，停在下载阶段开头。
async function throughLatency(r: Rig) {
  const started = await startThroughSelection(r)
  for (const [index, ms] of [11, 28, 34].entries()) {
    await latencySample(r, index + 1, ms)
  }
  return started
}

function downloadPhase(r: Rig) {
  const phase = r.phases.find(entry => entry.direction === 'download')
  assert.ok(phase, 'download phase should have started')
  return phase
}

function uploadPhase(r: Rig) {
  const phase = r.phases.find(entry => entry.direction === 'upload')
  assert.ok(phase, 'upload phase should have started')
  return phase
}

test('延迟阶段每次采样完成后仪表盘更新为该次采样值', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const latency = seen.filter(state => state.phase === 'latency')
  assert.deepEqual(readings(latency), [null, 11, 28, 34])
})

test('首个样本即发布读数，不再等凑满一秒窗口', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)
  // 进入下载阶段时上一阶段的延迟读数不能留在仪表盘上。
  assert.equal(seen.at(-1)?.reading, null)
  assert.equal(seen.at(-1)?.phase, 'download')

  // 首条样本自带窗口（适配器从本方向开始传输起算耗时），到达即发布，不必先攒满一秒。
  // 真机上「中间好几秒显示 —」就是旧实现等满一秒且锚点不前移造成的。
  r.advance(300)
  phase.limits.onProgress?.(32_768, 300)
  assert.equal(liveReading(r), 32_768 * 8 / (300 * 1000))

  // 同一毫秒内的多个分块构不成窗口：锚点不前移，字节也不会丢。
  phase.limits.onProgress?.(65_536, 300)
  assert.equal(liveReading(r), 32_768 * 8 / (300 * 1000))
})

test('样本间隔 300/800/1500 ms 都发布读数，读数连续且末值不回落到占位', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  // 三种间隔都小于保持期（2 × 1000 ms），每条样本都必须发布读数，锚点随之前移。
  r.advance(300)
  phase.limits.onProgress?.(65_536, 300)
  r.advance(800)
  phase.limits.onProgress?.(196_608, 1_100)
  r.advance(1_500)
  phase.limits.onProgress?.(393_216, 2_600)

  assert.deepEqual(
    seen.filter(state => state.phase === 'download' && state.reading !== null).map(state => state.reading),
    [
      65_536 * 8 / (300 * 1000),
      (196_608 - 65_536) * 8 / (800 * 1000),
      (393_216 - 196_608) * 8 / (1_500 * 1000),
    ],
  )
  // 末个读数距保持期还有 500 ms，此刻仍停在仪表盘上而不是占位。
  r.advance(500)
  assert.equal(liveReading(r), (393_216 - 196_608) * 8 / (1_500 * 1000))
})

test('空档超过保持期（2 × 读数基准）才回落待测占位', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  r.advance(400)
  phase.limits.onProgress?.(32_768, 400)
  const published = 32_768 * 8 / (400 * 1000)
  assert.equal(liveReading(r), published)

  // 保持期内没有新样本：读数保留，不回落到占位。
  r.advance(1_999)
  assert.equal(liveReading(r), published)

  // 越过保持期：回落待测占位。
  r.advance(2)
  assert.equal(liveReading(r), null)

  // 空档后的首条样本只重新立锚点，不把空档里的累计字节除进一个小窗口（那会虚高）。
  r.advance(300)
  phase.limits.onProgress?.(1_000_000, 2_700)
  assert.equal(liveReading(r), null)
  // 再下一条样本按两样本之间的真实增量发布。
  r.advance(300)
  phase.limits.onProgress?.(1_200_000, 3_000)
  assert.equal(liveReading(r), (1_200_000 - 1_000_000) * 8 / (300 * 1000))
  assert.equal(seen.filter(state => state.phase === 'download' && state.reading === null).length, 2)
})

test('高带宽下每个新样本都发布一次读数，不再按整秒节流', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)
  let bytes = 0
  // 3 秒、每 100 ms 一块：30 条样本，每条都是 100 ms 窗口的实测增量。
  for (let index = 0; index < 30; index++) {
    r.advance(100)
    bytes += 65_536
    phase.limits.onProgress?.(bytes, (index + 1) * 100)
  }
  const published = seen.filter(state => state.phase === 'download' && state.reading !== null)
  assert.equal(published.length, 30)
  assert.equal(published.at(-1)?.reading, 65_536 * 8 / (100 * 1000))
})

test('进入上传阶段清空上一方向读数，实时上报不污染最终读数', async () => {
  const r = rig()
  const { handle, seen } = await throughLatency(r)
  const download = downloadPhase(r)
  // 阶段开始时没有墙钟锚点，首条可发布的读数用适配器自带的窗口换算，不依赖前一个样本。
  r.advance(24)
  download.limits.onProgress?.(32_768, 24)
  assert.equal(liveReading(r), 32_768 * 8 / (24 * 1000))
  r.advance(1_000)
  download.limits.onProgress?.(98_304, 1_024)
  assert.equal(liveReading(r), (98_304 - 32_768) * 8 / 1_000_000)
  r.advance(24)
  download.done({
    ...r.probes[0]!.identity,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 65_536,
    elapsedMs: 1_024,
  })
  await setImmediate()

  const upload = uploadPhase(r)
  const entering = seen.at(-1)!
  assert.equal(entering.phase, 'upload')
  // 下载结束即换上底部三格的已完成读数，仪表盘回到待测占位。
  assert.equal(entering.reading, null)
  assert.equal(entering.completed.downloadMbps, 0.512)

  // 上传进入阶段后上一方向读数已清空，首条样本按适配器自带的窗口发布（不等第二条）。
  upload.limits.onProgress?.(131_072, 200)
  assert.equal(liveReading(r), 131_072 * 8 / (200 * 1000))

  r.advance(512)
  upload.done({
    ...r.probes[0]!.identity,
    direction: 'upload',
    validEnd: true,
    ackRound: r.probes[0]!.identity.measurementRound,
    serverReceivedBytes: 65_536,
    elapsedMs: 512,
  })
  const outcome = await handle.result
  assert.equal(r.session.getState().status, 'succeeded')
  assert.deepEqual(outcome, {
    status: 'succeeded',
    roundId: 'live-round',
    probeMs: 11,
    controlKind: 'socket',
    budgetLimited: { download: true, upload: true },
    result: {
      // 延迟口径是三次往返取最小值（11/28/34 中的 11），不随实时上报改变。
      latencyMs: 11,
      // 实时上报的 5.24 Mbps 不参与结算：两个方向都只按结算事实换算。
      downloadMbps: 0.512,
      uploadMbps: 1.024,
      // 下载阶段的两条样本把时钟推了 24 + 1 000 + 24 ms（末个 24 是结算前的一小段）。
      completedAt: 1_700_000_001_000 + 11 + 11 + 28 + 34 + 24 + 1_000 + 24 + 512,
      networkType: 'wifi',
      nodeLabel: '合成站 A',
    },
  })
})
