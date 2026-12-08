import type { MeasurementConnection, PhaseLimits } from '../../src/features/speed-test/candidate-measurement.ts'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestRunningState } from '../../src/features/speed-test/contracts.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { CONFIGURED_READING_INTERVAL_MS, READING_INTERVAL_DEFAULT_MS } from '../../src/features/speed-test/candidate-round-contract.ts'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { candidate, downloadSource, fakeClock } from '../speed-test-measurement/fixture.ts'

// 运行态仪表盘读数的发布路径：测量层按累计量上报，轮次层按固定节拍（默认 1 秒，构建期可配置）
// 结算一次并写进 `SpeedTestRunningState.reading`，用 2 倍节拍的保持期把读数留在仪表盘上。
// 最终读数仍只由方向结算产出，两组断言分开写。
interface Probe {
  readonly identity: RoundIdentity
  done: (reading: CandidateControlReading) => void
}

interface PhaseProbe {
  readonly direction: 'download' | 'upload'
  readonly limits: PhaseLimits
  done: (fact: unknown) => void
}

function rig(options: { readonly readingIntervalMs?: number } = {}) {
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
  }, options)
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

// 下载阶段发布过的读数（不含占位）：用来数「发布了几次」。
function published(seen: SpeedTestRunningState[]) {
  return seen.filter(state => state.phase === 'download' && state.reading !== null)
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

test('默认节拍与契约里的默认配置一致', () => {
  // 用例默认走生产配置；下面按 500 ms 节拍跑的用例显式注入，不用改环境变量。
  assert.equal(CONFIGURED_READING_INTERVAL_MS, READING_INTERVAL_DEFAULT_MS)
  assert.equal(READING_INTERVAL_DEFAULT_MS, 1_000)
})

test('延迟阶段三条采样落在同一拍内只刷新一次读数', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const latency = seen.filter(state => state.phase === 'latency')
  // 进入阶段先回占位（null），首条采样立即发布，第二、三条采样只落在本拍待结算点上；
  // 三次采样分别花掉 11/28/34 ms，都远在 1 秒节拍内，所以不会再各刷新一次。
  assert.deepEqual(readings(latency), [null, 11])
})

test('延迟阶段的后续拍按节拍发布待结算的采样值', async () => {
  const r = rig()
  await startThroughSelection(r)
  await latencySample(r, 1, 11)
  await latencySample(r, 2, 28)
  // 第二条采样还没到拍点：仪表盘停在首条采样值上。
  assert.equal(liveReading(r), 11)
  // 越过一拍：本拍最新的采样值被发布。
  r.advance(1_000)
  assert.equal(liveReading(r), 28)
})

test('首条样本立即发布，同时启动节拍', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)
  // 进入下载阶段时上一阶段的延迟读数不能留在仪表盘上。
  assert.equal(seen.at(-1)?.reading, null)
  assert.equal(seen.at(-1)?.phase, 'download')

  // 首条样本自带窗口（适配器从本方向开始传输起算耗时），到达即发布，不等一拍。
  // 真机上「中间好几秒显示 —」就是旧实现等满一秒且锚点不前移造成的，节拍不能再把它带回来。
  r.advance(300)
  phase.limits.onProgress?.(32_768, 300)
  assert.equal(liveReading(r), 32_768 * 8 / (300 * 1000))

  // 同一条拍内到达的样本只更新待结算点，不再逐条重写数字。
  phase.limits.onProgress?.(65_536, 300)
  assert.equal(liveReading(r), 32_768 * 8 / (300 * 1000))
  assert.equal(published(seen).length, 1)
})

test('一拍内到达的多条样本只发布一次，读数按本拍累计增量换算', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  // 首条样本：65536 字节 / 300 ms。
  r.advance(300)
  phase.limits.onProgress?.(65_536, 300)
  // 同一拍内又到三条样本，各自 300 ms：都不发布，只留最后一条（累计 393216 字节）。
  r.advance(300)
  phase.limits.onProgress?.(196_608, 600)
  r.advance(300)
  phase.limits.onProgress?.(393_216, 900)
  assert.equal(published(seen).length, 1)

  // 越过拍点（首条样本后 1000 ms）：按「本拍样本 − 上次发布点」结算。
  // 窗口是墙钟之间的 600 ms，不是 900 ms：末个样本落在 600 ms 处，节拍不改变窗口口径。
  r.advance(400)
  assert.equal(liveReading(r), (393_216 - 65_536) * 8 / (600 * 1000))
  assert.equal(published(seen).length, 2)
})

test('一拍内 10 MB / 1000 ms 结算为 80 Mbps', async () => {
  const r = rig()
  await throughLatency(r)
  const phase = downloadPhase(r)

  // 首条样本立锚点，起点是它到达的时刻。
  r.advance(100)
  phase.limits.onProgress?.(65_536, 100)
  // 越过一拍：拍内没有新样本，读数保留，锚点不动。
  r.advance(1_000)
  // 本节拍收到 10 MB，累计到 10 065 536 字节，落在拍点之后 1100 ms 处。
  phase.limits.onProgress?.(10_065_536, 1_100)
  // 下一拍到点：增量 10 MB、窗口 1000 ms。
  r.advance(1_000)
  assert.equal(liveReading(r), 80_000_000 / 1_000_000)
  assert.equal(liveReading(r), 80)
})

test('1 秒内 30 个样本最多发布 2 次读数，逐条回调不再逐个重写仪表盘', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  // 直链分块实测每秒数十次回调：这里 30 条样本、每 33 ms 一条，共 990 ms。
  // 时钟从 1000 起算，选点与三次延迟采样花掉 11 + 11 + 28 + 34。
  const elapsedBeforeDownload = 11 + 11 + 28 + 34
  r.advance(33)
  phase.limits.onProgress?.(65_536, 33)
  const firstAt = 1_000 + elapsedBeforeDownload + 33
  let bytes = 65_536
  let at = firstAt
  for (let index = 1; index < 30; index++) {
    r.advance(33)
    bytes += 65_536
    at += 33
    phase.limits.onProgress?.(bytes, (index + 1) * 33)
  }
  // 990 ms 内只有首条样本那一次发布：修复前这里是 30 次。
  assert.equal(published(seen).length, 1)
  assert.equal(liveReading(r), 65_536 * 8 / (33 * 1000))

  // 越过第一个拍点（首条样本后 1000 ms）：本拍最后一条样本结算，整秒总共两次发布。
  r.advance(firstAt + 1_000 - at)
  assert.equal(published(seen).length, 2)
  assert.equal(liveReading(r), (bytes - 65_536) * 8 / ((at - firstAt) * 1000))
})

test('空档超过 2 倍节拍才回落待测占位', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  r.advance(400)
  phase.limits.onProgress?.(32_768, 400)
  const published_ = 32_768 * 8 / (400 * 1000)
  assert.equal(liveReading(r), published_)

  // 空档 1000 ms（等于一拍）：拍点上保持上一读数，不发布也不回占位。
  r.advance(1_000)
  assert.equal(liveReading(r), published_)
  // 空档 2000 ms（正好等于 2 倍节拍）：仍然不算「超过」，读数继续留着。
  r.advance(1_000)
  assert.equal(liveReading(r), published_)
  // 空档 3000 ms：越过保持期，回待测占位。
  r.advance(1_000)
  assert.equal(liveReading(r), null)

  // 空档后的首条样本只重新立锚点，不把空档里的累计字节除进一个小窗口（那会虚高），
  // 所以下一个拍点不发布。
  r.advance(300)
  phase.limits.onProgress?.(1_000_000, 3_400)
  assert.equal(liveReading(r), null)
  r.advance(700)
  assert.equal(liveReading(r), null)

  // 再下一条样本在下一拍按两样本之间的真实增量发布。
  r.advance(300)
  phase.limits.onProgress?.(1_600_000, 4_400)
  r.advance(700)
  assert.equal(liveReading(r), (1_600_000 - 1_000_000) * 8 / (1_000 * 1000))
  assert.equal(seen.filter(state => state.phase === 'download' && state.reading === null).length, 2)
})

test('段间隙内有在途传输时读数不回待测占位', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  // 段 1 在 300 ms 内交付 64 KiB：宿主对带 `Content-Length` 的响应不回调分块，
  // 字节只在段完成时到达一次。
  r.advance(300)
  phase.limits.onProgress?.(65_536, 300)
  const first = 65_536 * 8 / (300 * 1_000)
  assert.equal(liveReading(r), first)

  // 段 2 已发出：2.5 秒内没有任何样本，但本方向一直在传输。
  phase.limits.onTransfer?.(true)
  for (let index = 0; index < 5; index++) {
    r.advance(500)
    assert.equal(liveReading(r), first, `传输中的第 ${index + 1} 个 500 ms 不得回待测占位`)
  }

  // 段 2 完成：样本到达后按「本拍样本 − 上次发布点」的真实窗口发布，
  // 分母含段间隙（段间等待本来就在该方向的真实耗时里）。
  phase.limits.onProgress?.(720_896, 2_800)
  assert.equal(liveReading(r), first)
  r.advance(1_000)
  assert.equal(liveReading(r), (720_896 - 65_536) * 8 / (2_500 * 1_000))

  // 整个下载阶段只在进入阶段时出现过一次占位。
  assert.equal(seen.filter(state => state.phase === 'download' && state.reading === null).length, 1)
})

test('确认无在途传输的空档超过保持期仍回待测占位', async () => {
  const r = rig()
  const { seen } = await throughLatency(r)
  const phase = downloadPhase(r)

  r.advance(300)
  phase.limits.onProgress?.(65_536, 300)
  const first = 65_536 * 8 / (300 * 1_000)
  assert.equal(liveReading(r), first)

  // 传输中：1.5 秒没有样本也保留读数。
  phase.limits.onTransfer?.(true)
  r.advance(1_500)
  assert.equal(liveReading(r), first)

  // 本方向已无在途请求（例如链路停了、段也没有续发）：空档回到「距上次发布」的判据。
  phase.limits.onTransfer?.(false)
  r.advance(3_000)
  assert.equal(liveReading(r), null)
  assert.equal(seen.filter(state => state.phase === 'download' && state.reading === null).length, 2)
})

test('注入 500 ms 节拍：拍点与保持期都按它换算', async () => {
  const r = rig({ readingIntervalMs: 500 })
  await throughLatency(r)
  const phase = downloadPhase(r)

  r.advance(400)
  phase.limits.onProgress?.(32_768, 400)
  const published_ = 32_768 * 8 / (400 * 1000)
  assert.equal(liveReading(r), published_)

  // 空档 900 ms，只越过保持在 2 × 500 = 1000 ms 之前：读数保留。
  r.advance(900)
  assert.equal(liveReading(r), published_)
})

test('注入 500 ms 节拍：空档 1 200 ms 越过 2 倍节拍，先回占位再重新立锚点', async () => {
  const r = rig({ readingIntervalMs: 500 })
  await throughLatency(r)
  const phase = downloadPhase(r)

  r.advance(400)
  phase.limits.onProgress?.(32_768, 400)
  assert.equal(liveReading(r), 32_768 * 8 / (400 * 1000))

  // 空档 1 200 ms 后到达一条样本：它落在已经越过 1000 ms 保持期的那一拍上，本拍只回占位、
  // 不发布，样本用来重新立锚点。
  r.advance(1_200)
  phase.limits.onProgress?.(1_000_000, 1_600)
  r.advance(500)
  assert.equal(liveReading(r), null)

  // 重新立好锚点后，下一拍按两样本之间的真实增量发布。
  r.advance(500)
  phase.limits.onProgress?.(1_200_000, 2_600)
  r.advance(500)
  assert.equal(liveReading(r), (1_200_000 - 1_000_000) * 8 / (1_000 * 1000))
})

test('进入上传阶段清空上一方向读数，实时上报不污染最终读数', async () => {
  const r = rig()
  const { handle, seen } = await throughLatency(r)
  const download = downloadPhase(r)
  // 阶段开始时没有墙钟锚点，首条可发布的读数用适配器自带的窗口换算，不依赖前一个样本。
  r.advance(24)
  download.limits.onProgress?.(32_768, 24)
  assert.equal(liveReading(r), 32_768 * 8 / (24 * 1000))
  // 越过一个拍点再送样本：下一拍按两锚点之间的增量发布。
  r.advance(1_000)
  download.limits.onProgress?.(98_304, 1_024)
  r.advance(1_000)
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

  // 上传进入阶段后上一方向读数已清空，首条样本按适配器自带的窗口发布（不等拍点）。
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
      // 实时上报的读数不参与结算：两个方向都只按结算事实换算。
      downloadMbps: 0.512,
      uploadMbps: 1.024,
      // 选点 11 + 延迟 11/28/34 + 下载 24 + 一拍 1000 + 一拍 1000 + 24 + 上传 512。
      completedAt: 1_700_000_001_000 + 11 + 11 + 28 + 34 + 24 + 1_000 + 1_000 + 24 + 512,
      networkType: 'wifi',
      nodeLabel: '合成站 A',
    },
  })
})
