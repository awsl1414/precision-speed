import type { MeasurementConnection, PhaseLimits } from '../../src/features/speed-test/candidate-measurement.ts'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestRunningState } from '../../src/features/speed-test/contracts.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { candidate, downloadSource, fakeClock } from '../speed-test-measurement/fixture.ts'

// 运行态仪表盘读数的发布路径：测量层按累计量上报，轮次层按秒节流后写进
// `SpeedTestRunningState.reading`。最终读数仍只由方向结算产出，两组断言分开写。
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

test('下载读数用满 1 秒的增量窗口换算：首个读数不再从首块起算', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)
  // 进入下载阶段时上一阶段的延迟读数不能留在仪表盘上。
  assert.equal(seen.at(-1)?.reading, null)
  assert.equal(seen.at(-1)?.phase, 'download')

  // 首个上报只记锚点：没有前一个点，窗口不完整，仪表盘保持待测占位。
  // 这一点正是真机上「开局十倍虚高」的来源——旧实现拿这段瞬时值当读数。
  phase.limits.onProgress?.(32_768, 100)
  assert.equal(liveReading(r), null)

  // 不足一个节流间隔的上报同样不发布，锚点也不前移。
  r.advance(400)
  phase.limits.onProgress?.(65_536, 500)
  assert.equal(liveReading(r), null)

  // 满 1 秒：用这一整段窗口的增量换算，得到的才是稳定速率。
  r.advance(600)
  phase.limits.onProgress?.(98_304, 1_100)
  assert.equal(liveReading(r), (98_304 - 32_768) * 8 / 1_000_000)

  // 窗口不足一秒时继续按住，读数停留在上一次发布的值。
  r.advance(500)
  phase.limits.onProgress?.(131_072, 1_600)
  assert.equal(liveReading(r), (98_304 - 32_768) * 8 / 1_000_000)

  // 再满一秒后放行，窗口从上一个发布点起算。
  r.advance(500)
  phase.limits.onProgress?.(163_840, 2_100)
  assert.equal(liveReading(r), (163_840 - 98_304) * 8 / 1_000_000)

  const published = seen.filter(state => state.phase === 'download' && state.reading !== null)
  assert.equal(published.length, 2)
})

test('高带宽下连续分块上报按窗口节流，不会逐块刷新', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)
  let bytes = 0
  // 3 秒、每 100 ms 一块：首个上报只记锚点，之后每满 1 秒发布一次，共两次。
  for (let index = 0; index < 30; index++) {
    r.advance(100)
    bytes += 65_536
    phase.limits.onProgress?.(bytes, (index + 1) * 100)
  }
  assert.equal(seen.filter(state => state.phase === 'download' && state.reading !== null).length, 2)
})

test('进入上传阶段清空上一方向读数，实时上报不污染最终读数', async () => {
  const r = rig()
  const { handle, seen } = await throughLatency(r)
  const download = downloadPhase(r)
  // 两个相距 1 秒的点才构成一个可发布的窗口。
  download.limits.onProgress?.(32_768, 100)
  r.advance(1_000)
  download.limits.onProgress?.(98_304, 1_100)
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

  // 远超实际能力的实时上报也不能进入最终成绩：它至多成为窗口锚点，不直接当读数。
  upload.limits.onProgress?.(1_000_000_000, 1)
  assert.equal(liveReading(r), null)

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
      downloadMbps: 0.512,
      uploadMbps: 1.024,
      completedAt: 1_700_000_001_000 + 11 + 11 + 28 + 34 + 1_024 + 512,
      networkType: 'wifi',
      nodeLabel: '合成站 A',
    },
  })
})
