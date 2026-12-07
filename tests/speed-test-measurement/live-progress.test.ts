import type { RoundCandidate } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestClock } from '../../src/features/speed-test/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, candidateDownload, downloadSource, fakeClock, fakeConnectSocket, fakeRequester, identity, nodeBatchSource, zeros } from './fixture.ts'

// 实时读数的上报链路：适配器按累计字节回调，候选层补齐方向，轮次层换算成仪表盘读数。
// 最终读数仍只由方向结束时的结算产出，所以每条用例都同时钉住上报序列与结算事实。
interface Progress {
  readonly direction: string
  readonly bytes: number
  readonly elapsedMs: number
}

// 下行按响应级来源分派：直链单连接、单请求（按 Range 分段推进），一次 download 只登记一个请求。
// 下载占 calls[0]，上传从 calls[1] 起。这里的索引基数必须与适配器的请求数一致，否则会把
// 下载请求当成上传段，方向永远等不到结算。
const DOWNLOAD_REQUESTS = 1
// 站点的下载预算，与 `candidate()` 夹具同值；直链累计到它即结算该方向。
const DOWNLOAD_BUDGET_BYTES = 65_536
// 用例统一用超时兜底：适配器或候选层任何一侧漏掉结算时，让该用例快速失败，
// 而不是让整轮测试挂到宿主超时。
const TIMEOUT = 5_000

async function flush() {
  await setImmediate()
}

// 直链单连接：累计到下载预算即结算，随后阶段切到上传。直链不接受 200，
// 这里用分块推进，而不是伪造一条整段 200 响应。
function settleDownload(requester: ReturnType<typeof fakeRequester>, clock: ReturnType<typeof fakeClock>) {
  const call = requester.calls[0]
  if (!call) {
    throw new Error('download not requested')
  }
  for (let sent = 0; sent < DOWNLOAD_BUDGET_BYTES; sent += 32_768) {
    clock.advance(100)
    requester.chunk(0, new ArrayBuffer(32_768))
  }
}

test('下载按分块累计上报字节，窗口起点是本方向开始传输的时刻', { timeout: TIMEOUT }, async () => {
  const clock = fakeClock(1_000)
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({ clock, request: requester.request, connectSocket: sockets.connectSocket })
  const station = candidate()
  const progress: Progress[] = []
  const job = measureCandidate({
    batch: { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    adapterFor: () => adapter,
    onProgress: (direction, bytes, elapsedMs) => progress.push({ direction, bytes, elapsedMs }),
  })
  await flush()
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(1_024))
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(1_024))
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(1_024))
  await flush()
  // 窗口从该方向开始传输算起：首块到达时已过 100 ms，所以首块就有可换算的读数。
  assert.deepEqual(progress, [
    { direction: 'download', bytes: 1_024, elapsedMs: 100 },
    { direction: 'download', bytes: 2_048, elapsedMs: 200 },
    { direction: 'download', bytes: 3_072, elapsedMs: 300 },
  ])
  job.cancel()
  await job.result
})

test('上传按已确认段累计上报，起点是首段回执', { timeout: TIMEOUT }, async () => {
  const clock = fakeClock(1_000)
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({ clock, request: requester.request, connectSocket: sockets.connectSocket, uploadSegmentBytes: 4_096 })
  const base = candidate()
  const station = candidate({ budget: { ...base.budget, uploadMaxBytes: 16_384, totalMaxBytes: 16_384 + base.budget.downloadMaxBytes } })
  const progress: Progress[] = []
  const job = measureCandidate({
    batch: { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    adapterFor: () => adapter,
    onProgress: (direction, bytes, elapsedMs) => progress.push({ direction, bytes, elapsedMs }),
  })
  await flush()
  // 下载阶段先累计到预算结算，否则阶段推不到上传；这里只钉住上传的上报序列。
  settleDownload(requester, clock)
  await flush()
  // 下载推进时也会上报实时读数，本用例只关心上传序列，清掉已记录的下载上报。
  progress.length = 0
  // 上传四段：每段回执 4096 字节，段间各 100 ms。上传段排在下载请求之后。
  for (let segment = 0; segment < 4; segment++) {
    clock.advance(100)
    requester.calls[DOWNLOAD_REQUESTS + segment]!.options.success({ statusCode: 200, data: ascii('upload size:4096'), header: {} })
  }
  const outcome = await job.result
  assert.equal(outcome.kind, 'complete')
  assert.deepEqual(progress, [
    { direction: 'upload', bytes: 8_192, elapsedMs: 100 },
    { direction: 'upload', bytes: 12_288, elapsedMs: 200 },
    { direction: 'upload', bytes: 16_384, elapsedMs: 300 },
  ])
})

test('实时上报不改变方向结算事实', { timeout: TIMEOUT }, async () => {
  const script = [32_768, 32_768]
  async function run(withProgress: boolean) {
    const clock = fakeClock(1_000)
    const requester = fakeRequester()
    const sockets = fakeConnectSocket()
    const adapter = createWechatMeasurementAdapter({ clock, request: requester.request, connectSocket: sockets.connectSocket })
    const station = candidate()
    const seen: Progress[] = []
    const job = measureCandidate({
      batch: { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
      candidateId: station.id,
      clock,
      adapterFor: () => adapter,
      ...(withProgress ? { onProgress: (direction: string, bytes: number, elapsedMs: number) => seen.push({ direction, bytes, elapsedMs }) } : {}),
    })
    await flush()
    for (const bytes of script) {
      clock.advance(100)
      requester.chunk(0, new ArrayBuffer(bytes))
    }
    await flush()
    clock.advance(300)
    // 上传预算 65536 一段发完；这一段排在下载请求之后。
    requester.calls[DOWNLOAD_REQUESTS]!.options.success({ statusCode: 200, data: ascii('upload size:65536'), header: {} })
    return { outcome: await job.result, progress: seen }
  }
  const without = await run(false)
  const with_ = await run(true)
  assert.deepEqual(without.progress, [])
  assert.deepEqual(with_.progress, [
    { direction: 'download', bytes: 32_768, elapsedMs: 100 },
    { direction: 'download', bytes: 65_536, elapsedMs: 200 },
  ])
  assert.deepEqual(with_.outcome, without.outcome)
})

// 全链路：真实适配器 + 候选层 + 轮次层，仪表盘读数在 1 秒内出现且随时间变化。
function fullStack() {
  const inner = fakeClock(1_000)
  const clock: SpeedTestClock & { advance: (ms: number) => void } = {
    now: inner.now,
    calendarNow: () => 1_700_000_000_000 + inner.now(),
    schedule: inner.schedule,
    advance: inner.advance,
  }
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({
    clock,
    request: requester.request,
    connectSocket: sockets.connectSocket,
    uploadSegmentBytes: 4_096,
  })
  const station: RoundCandidate = candidate()
  const batch = { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'stack-round', deadlineMs: 31_000, candidates: [station] }
  const session = createV1RoundSession({
    clock,
    createRoundId: () => 'stack-round',
    readIpHintConsent: () => false,
    readConnection: async () => 'wifi',
    subscribeConnection: () => () => {},
    readCandidates: () => ({ result: Promise.resolve({ kind: 'ready' as const, batch }), cancel() {} }),
    adapterFor: id => id === station.adapterId ? adapter : undefined,
  })
  async function control(index: number, elapsedMs: number) {
    // 一次往返：发出 PING 后时钟前进 elapsedMs，回显到达即为该次采样耗时。
    sockets.open(index)
    clock.advance(elapsedMs)
    sockets.message(index, sockets.calls[index]!.sent[0]!)
    await flush()
  }
  return { session, requester, sockets, clock, control }
}

test('全链路：下载读数在首块即出现，且每个窗口只含该窗口的真实增量', { timeout: TIMEOUT }, async () => {
  const r = fullStack()
  const seen: number[] = []
  r.session.subscribe((state) => {
    if (state.status === 'running' && state.reading !== null) {
      seen.push(state.reading)
    }
  })
  const handle = r.session.startRound()
  assert.ok(handle)
  await flush()
  // 选点探测 + 三次延迟采样（每站一次往返）。
  await r.control(0, 23)
  const entering = r.session.getState()
  assert.equal(entering.status === 'running' ? entering.phase : undefined, 'latency')
  assert.equal(entering.status === 'running' ? entering.reading : undefined, null)
  for (const index of [1, 2]) {
    await r.control(index, 23)
    const sample = r.session.getState()
    assert.equal(sample.status === 'running' ? sample.phase : undefined, 'latency')
    assert.equal(sample.status === 'running' ? sample.reading : undefined, 23)
  }
  await r.control(3, 23)
  const downloading = r.session.getState()
  assert.equal(downloading.status === 'running' ? downloading.phase : undefined, 'download')
  assert.equal(downloading.status === 'running' ? downloading.reading : undefined, null)
  // 三次延迟采样各花 23 ms，全落在同一个 1 秒节拍内：首条立即发布，后两条只更新拍内
  // 待结算点，所以仪表盘只刷新一次。修复前这里是 [23, 23, 23]——那正是用户报的闪动。
  assert.deepEqual(seen, [23])

  // 下载：每 100 ms 一块。首块自带窗口（适配器从该方向开始传输算起），到达即发布，不用等拍点。
  const download = r.requester.calls[0]!
  assert.equal(download.options.method, 'GET')
  const beforeDownload = seen.length
  for (let index = 0; index < 14; index++) {
    r.clock.advance(100)
    r.requester.chunk(0, new ArrayBuffer(4_096))
  }
  await flush()
  const during = r.session.getState()
  const published = during.status === 'running' ? during.reading : null
  assert.ok(published !== null && published > 0, '首块到达就应出现非零实时读数')
  // 关键回归：每条读数只按相邻锚点之间的真实增量换算（这里每窗口一块 4 KiB / 100 ms），
  // 不会把首块之前已传的字节摊进一个小窗口，因此不会出现真机上那种开局十倍虚高。
  const perWindow = 4_096 * 8 / (100 * 1_000)
  assert.ok(Math.abs(published - perWindow) < 1e-9, `读数 ${published} 应等于该窗口的真实增量 ${perWindow}`)
  // 1 400 ms 的 14 块只发布两次：首块一次，首块后第一个拍点一次。修复前是 14 次——
  // 发布频率不再等于适配器回调频率，这正是本次修复的目标。
  assert.equal(seen.length - beforeDownload, 2)
  handle.cancel()
  await handle.result
})

// 同一组字节与耗时，两条事件源（分块回调 / 段完成回调）必须产出同一读数：
// 窗口起点是本方向开始传输的时刻，所以字节覆盖区间与耗时覆盖区间完全相同。
test('分块回调与段完成回调在同一字节与耗时下产出同一读数', async () => {
  async function settleWith(chunked: boolean) {
    const clock = fakeClock(1_000)
    const requester = fakeRequester({ chunked })
    const instance = createWechatMeasurementAdapter({ clock, request: requester.request, random: () => 0.5 })
    const progress: { bytes: number, elapsedMs: number }[] = []
    const limits = {
      deadlineMs: 6_000,
      maxBytes: 4_096,
      onProgress: (bytes: number, elapsedMs: number) => progress.push({ bytes, elapsedMs }),
    }
    const operation = instance.open(candidate(), identity, limits).download(limits)
    if (chunked) {
      // 每 100 ms 到达 1 KiB，最后一笔在 400 ms；第 4 笔即到预算。
      for (let step = 0; step < 4; step++) {
        clock.advance(100)
        requester.chunk(0, zeros(1_024))
      }
    }
    else {
      // 同一时刻同一批字节，只走段完成回调。
      clock.advance(400)
      requester.calls[0]!.options.success({ statusCode: 206, data: zeros(4_096), header: {} })
    }
    return { fact: await operation.result, progress, listeners: requester.calls[0]!.listeners.length }
  }

  const streamed = await settleWith(true)
  const buffered = await settleWith(false)
  // 前提：一条路径真的注册了分块回调，另一条完全没有。
  assert.equal(streamed.listeners, 1)
  assert.equal(buffered.listeners, 0)
  // 结算事实完全一致：字节与耗时同源，不因宿主行为不同而变。
  assert.deepEqual(streamed.fact, buffered.fact)
  assert.deepEqual(streamed.fact, {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 4_096,
    elapsedMs: 400,
  })
  // 两条路径的末次上报也是同一读数（段完成上报与整段同刻同字节）。
  assert.deepEqual(streamed.progress.at(-1), buffered.progress.at(-1))
  assert.deepEqual(buffered.progress, [{ bytes: 4_096, elapsedMs: 400 }])
})

// 宿主对带 `Content-Length` 的响应不回调分块时，段完成是唯一的字节到达信号，
// 实时读数必须由它推进，而不是整段显示零直到方向结束。
test('宿主不注册分块回调时，段完成仍推进实时读数且字节单调不减', async () => {
  const clock = fakeClock(1_000)
  const requester = fakeRequester({ chunked: false })
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, random: () => 0.5 })
  const segment = 10 * 1024 * 1024
  const progress: { bytes: number, elapsedMs: number }[] = []
  const limits = {
    deadlineMs: 41_000,
    maxBytes: 2 * segment,
    onProgress: (bytes: number, elapsedMs: number) => progress.push({ bytes, elapsedMs }),
  }
  const operation = instance.open(
    candidate(),
    { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() },
    limits,
  ).download(limits)
  // 宿主根本没有注册分块回调。
  assert.equal(requester.calls[0]!.listeners.length, 0)

  clock.advance(800)
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(segment), header: {} })
  assert.equal(progress.length, 1, '第一段完成就应该有读数')
  clock.advance(1_000)
  requester.calls[1]!.options.success({ statusCode: 200, data: zeros(segment), header: {} })

  for (let index = 1; index < progress.length; index++) {
    assert.ok(progress[index]!.bytes >= progress[index - 1]!.bytes, '字节必须单调不减')
    assert.ok(progress[index]!.elapsedMs > progress[index - 1]!.elapsedMs, '耗时必须递增')
  }
  // 两段各 10 MiB 到达预算，上报与结算同口径。
  assert.deepEqual(progress, [
    { bytes: segment, elapsedMs: 800 },
    { bytes: 2 * segment, elapsedMs: 1_800 },
  ])
  assert.deepEqual(await operation.result, {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 2 * segment,
    elapsedMs: 1_800,
  })
})

// 回归真机缺陷：三段 10 MiB 之间夹着 7.8 秒等待。分母必须覆盖该方向开始传输到结算的
// 全部真实耗时，否则分子含三段字节、分母只含末段，读数会虚高一个数量级。
test('段间长等待计入分母：三段 421.9 / 7820.2 / 840.7 ms 的结算读数约 27.7 Mbps', async () => {
  const clock = fakeClock(1_000)
  const requester = fakeRequester({ chunked: false })
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, random: () => 0.5 })
  const segment = 10 * 1024 * 1024
  const limits = { deadlineMs: 41_000, maxBytes: 3 * segment }
  const operation = instance.open(
    candidate(),
    { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() },
    limits,
  ).download(limits)

  // 抓包实测：10 MiB / 421.9 ms，10 MiB / 7820.2 ms，10 MiB / 840.7 ms。
  const spends = [421.9, 7_820.2, 840.7]
  for (let index = 0; index < spends.length; index++) {
    clock.advance(spends[index]!)
    requester.calls[index]!.options.success({ statusCode: 200, data: zeros(segment), header: {} })
  }

  const fact = await operation.result
  assert.ok(!(fact instanceof Error))
  const reading = fact as { effectiveBytes: number, elapsedMs: number }
  assert.equal(reading.effectiveBytes, 3 * segment)
  // 分母是首段发出到末段完成的真实耗时，包含段间 7.8 秒等待。
  assert.ok(Math.abs(reading.elapsedMs - 9_082.8) < 1e-6, `耗时 ${reading.elapsedMs}`)
  const mbps = reading.effectiveBytes * 8 / (reading.elapsedMs * 1_000)
  assert.ok(Math.abs(mbps - 27.7) <= 27.7 * 0.05, `读数 ${mbps} Mbps 应约 27.7 Mbps`)
  // 显式排除事故读数：847 Mbps 等于 30 MiB ÷ 297 ms，即分母只取末个事件。
  assert.ok(Math.abs(mbps - 847.334141) > 100, `读数 ${mbps} Mbps 不得接近事故值 847 Mbps`)
})
