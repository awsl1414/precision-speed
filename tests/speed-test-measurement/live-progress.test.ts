import type { RoundCandidate } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestClock } from '../../src/features/speed-test/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, downloadSource, fakeClock, fakeConnectSocket, fakeRequester } from './fixture.ts'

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

test('下载按分块累计上报字节，首个分块耗时为 0 时不产出读数', { timeout: TIMEOUT }, async () => {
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
  // 首块到达时「距首块」还是 0，换算不出速率，从第二块起累计上报。
  assert.deepEqual(progress, [
    { direction: 'download', bytes: 2_048, elapsedMs: 100 },
    { direction: 'download', bytes: 3_072, elapsedMs: 200 },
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
  assert.deepEqual(with_.progress, [{ direction: 'download', bytes: 65_536, elapsedMs: 100 }])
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

test('全链路：下载读数在满一秒窗口后出现，且不把首块前的字节算进开局值', { timeout: TIMEOUT }, async () => {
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
  assert.deepEqual(seen, [23, 23, 23])

  // 下载：每 100 ms 一块。首块到达时窗口为 0，适配器不发上报；首个上报只记窗口锚点，
  // 其后满一秒的样本才发布，所以最多发布一次。
  const download = r.requester.calls[0]!
  assert.equal(download.options.method, 'GET')
  for (let index = 0; index < 14; index++) {
    r.clock.advance(100)
    r.requester.chunk(0, new ArrayBuffer(4_096))
  }
  await flush()
  const during = r.session.getState()
  const published = during.status === 'running' ? during.reading : null
  assert.ok(published !== null && published > 0, '满一秒窗口后应出现非零实时读数')
  // 关键回归：读数只取该窗口内的增量（约 10 × 4 KiB），不会把首块前已传的字节摊进来，
  // 因此不会出现真机上那种开局十倍虚高。
  assert.ok(published <= 11 * 4_096 * 8 / 1_000_000 + 1e-9, `读数 ${published} 超出该窗口的真实增量`)
  handle.cancel()
  await handle.result
})
