import type { RoundCandidate } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { MeasurementRequestOptions } from '../../src/platform/wechat/measurement-adapter.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, candidateDownload, DIRECT, downloadSource, fakeClock, fakeConnectSocket, fakeRequester, HOST, identity, NODE_DOWNLOAD, nodeBatchSource, PORT, zeros } from './fixture.ts'

const LIMITS = { deadlineMs: 5000, maxBytes: 4096 }

function adapter(clock = fakeClock()) {
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const instance = createWechatMeasurementAdapter({
    clock,
    request: requester.request,
    connectSocket: sockets.connectSocket,
    random: () => 0.5,
  })
  return { clock, requester, sockets, instance }
}

async function outcome<T>(operation: { result: Promise<T> }): Promise<T | Error> {
  try {
    return await operation.result
  }
  catch (error) {
    return error as Error
  }
}

function rejectedRequest(options: MeasurementRequestOptions, message = 'fail'): void {
  options.fail({ errMsg: message })
}

test('authorize 仅接受 speedtest-cn-v3 且 socket 与 upload 同主机同端口的候选', () => {
  const { instance } = adapter()
  const ok = candidate()
  const fingerprint = instance.authorize(ok)
  assert.ok(fingerprint && /^[0-9a-f]{16}$/.test(fingerprint))
  assert.equal(instance.authorize(ok), fingerprint)
  // 指纹只看 socket 与 upload：换下载源不应让同一节点的指纹分裂。
  assert.equal(instance.authorize({ ...ok, upload: ok.upload }), fingerprint)

  const rejected = [
    candidate({ adapterId: 'other-adapter' }),
    candidate({ control: { kind: 'https-request', endpoint: { url: `https://${HOST}:${PORT}/hello`, hostname: HOST, explicitPort: PORT, effectivePort: PORT } } }),
    candidate({ upload: undefined }),
    candidate({ upload: { url: `https://${HOST}:443/upload`, hostname: HOST, explicitPort: 443, effectivePort: 443 } }),
    candidate({ socket: { url: `wss://${HOST}:${PORT}/not-ws`, hostname: HOST, explicitPort: PORT, effectivePort: PORT } }),
    candidate({ upload: { url: `https://${HOST}:${PORT}/other`, hostname: HOST, explicitPort: PORT, effectivePort: PORT } }),
    candidate({ upload: { url: `https://other.example.invalid:${PORT}/upload`, hostname: 'other.example.invalid', explicitPort: PORT, effectivePort: PORT } }),
  ] as RoundCandidate[]
  for (const entry of rejected) {
    assert.equal(instance.authorize(entry), undefined)
  }
})

test('control 以 PING 文本帧回显计算 RTT，并只接受同一帧内容', async () => {
  const { clock, sockets, instance } = adapter()
  const operation = instance.control({ purpose: 'latency', candidate: candidate(), identity, deadlineMs: 2000 })
  assert.equal(sockets.calls.length, 1)
  const call = sockets.calls[0]!
  assert.equal(call.options.url, `wss://${HOST}:${PORT}/ws`)
  assert.equal(call.options.perMessageDeflate, false)

  clock.advance(120)
  sockets.open(0)
  assert.deepEqual(call.sent, ['PING 1120'])

  // 非回显内容（例如代理错误页）不得被当成往返。
  sockets.message(0, 'proxy error')
  assert.equal(call.closed, 1)
  assert.ok((await outcome(operation)) instanceof Error)

  const second = instance.control({ purpose: 'selection', candidate: candidate(), identity, deadlineMs: 2000 })
  clock.advance(30)
  sockets.open(1)
  clock.advance(42)
  sockets.message(1, sockets.calls[1]!.sent[0]!)
  assert.deepEqual(await outcome(second), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    validEnd: true,
    elapsedMs: 42,
  })
  assert.equal(sockets.calls[1]!.closed, 1)
})

test('control 在截止前未回显、收到 ERROR 或 close/error 时均失败', async () => {
  for (const mode of ['timeout', 'error-text', 'close', 'error-event'] as const) {
    const { clock, sockets, instance } = adapter()
    const operation = instance.control({ purpose: 'selection', candidate: candidate(), identity, deadlineMs: 2000 })
    sockets.open(0)
    if (mode === 'timeout') {
      clock.advance(2000)
    }
    else if (mode === 'error-text') {
      sockets.message(0, 'ERROR node')
    }
    else if (mode === 'close') {
      sockets.closeEvent(0, 1002)
    }
    else { sockets.errorEvent(0) }
    assert.ok((await outcome(operation)) instanceof Error, mode)
    assert.equal(sockets.calls[0]!.closed, 1)
  }
})

test('control 取消后到达的回显不能产出读数', async () => {
  const { clock, sockets, instance } = adapter()
  const operation = instance.control({ purpose: 'latency', candidate: candidate(), identity, deadlineMs: 2000 })
  sockets.open(0)
  clock.advance(10)
  operation.cancel()
  sockets.message(0, sockets.calls[0]!.sent[0]!)
  assert.ok((await outcome(operation)) instanceof Error)
})

// 直链首段是探测段：固定小值，既测出宿主是否会流式回调，也让段长从实测速率起步。
// 段长此后按实测速率放大（见下面的自适应用例），所以断言只钉「不超过剩余预算」与「从 offset 接续」。
const PROBE_SEGMENT = 1024 * 1024

function expectRange(header: Readonly<Record<string, string>>, start: number, end: number): void {
  assert.equal(header.range, `bytes=${start}-${end}`)
}

test('download 直链首段用探测段长，只接受 206，段间累计字节到达预算即停', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 3 * 1024 * 1024 }
  const operation = instance.open(candidate(), identity, limits).download(limits)
  // 单连接、单请求：直链认 Range，请求里不带节点的 `?size=`。
  assert.equal(requester.calls.length, 1)
  const first = requester.calls[0]!
  assert.equal(first.options.method, 'GET')
  assert.equal(first.options.url, DIRECT)
  assert.equal(first.options.url.includes('size='), false)
  expectRange(first.options.header, 0, PROBE_SEGMENT - 1)
  assert.equal(first.options.redirect, 'manual')
  assert.equal(first.options.enableCache, false)
  assert.equal(first.options.enableChunked, true)

  clock.advance(100)
  requester.chunk(0, zeros(1024 * 1024))
  clock.advance(100)
  requester.chunk(0, zeros(1024 * 1024))
  // 首段以 206 完整返回：该段 2 MiB 计入样本，随即发出下一段。
  clock.advance(100)
  first.options.success({ statusCode: 206, data: zeros(2 * 1024 * 1024), header: {} })
  assert.equal(requester.calls.length, 2)
  // 下一段从上一段末尾接续，且不超过该方向剩余预算（3 MiB − 2 MiB）。
  expectRange(requester.calls[1]!.options.header, 2 * 1024 * 1024, 3 * 1024 * 1024 - 1)

  clock.advance(100)
  requester.chunk(1, zeros(1024 * 1024))
  // 第二段完成即累计到 3 MiB，达到预算即停。
  requester.calls[1]!.options.success({ statusCode: 206, data: zeros(1024 * 1024), header: {} })

  // 计时从该方向开始传输算起，末块取最后完成段的最后一个分块。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 3 * 1024 * 1024,
    elapsedMs: 400,
  })
  // 结算即在途请求中止，已经是完整段的连接不再触发中止。
  assert.equal(requester.calls[0]!.aborted, 0)
  assert.equal(requester.calls[1]!.aborted, 1)
})

test('download 直链在段内到达预算就结算并中止，不等 success 或 Content-Length', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 4096 }
  const operation = instance.open(candidate(), identity, limits).download(limits)
  clock.advance(100)
  requester.chunk(0, zeros(2048))
  clock.advance(50)
  requester.chunk(0, zeros(2048))
  // 到达字节上限即停，样本按预算封顶；在途段立即中止。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 4096,
    elapsedMs: 150,
  })
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('download 直链收到流式分块后段长取上限：窗口末尾不再碎成小段反复重连', async () => {
  const { clock, requester, instance } = adapter()
  // 10 秒窗口、预算远大于窗口内能读到的量，让窗口成为唯一约束。
  const limits = { deadlineMs: 10_000, maxBytes: 1_000_000_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)

  // 首段固定 1 MiB 探测段：段长不能一上来就按未知速率猜。
  expectRange(requester.calls[0]!.options.header, 0, PROBE_SEGMENT - 1)

  clock.advance(500)
  requester.chunk(0, zeros(1024 * 1024))
  requester.calls[0]!.options.success({ statusCode: 206, data: zeros(1024 * 1024), header: {} })

  // 首段收到过分块 = 宿主会流式交付 = 到点能用已收字节结算在途段，
  // 因此下一段直接取上限，而不是按「剩余时间 × 速率」估成越来越小的段。
  assert.equal(requester.calls.length, 2)
  const match = /^bytes=(\d+)-(\d+)$/.exec(requester.calls[1]!.options.header.range!)
  assert.ok(match)
  const start = Number(match[1])
  const length = Number(match[2]) - start + 1
  assert.equal(start, 1024 * 1024, '下一段必须从上一段末尾接续')
  assert.equal(length, 64 * 1024 * 1024)

  // 到点结算：在途段已收到的字节也计入，不因为段还没跑完就丢弃。
  clock.advance(4_000)
  requester.chunk(1, zeros(1024 * 1024))
  clock.advance(5_500)
  const fact = await outcome(operation) as { effectiveBytes: number, direction: string }
  assert.equal(fact.direction, 'download')
  // 已完成的首段 1 MiB 加在途段的 1 MiB。
  assert.equal(fact.effectiveBytes, 2 * 1024 * 1024)
})

test('download 直链不回调分块时段长按剩余窗口留余量，避免末尾整段作废', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 10_000, maxBytes: 1_000_000_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)

  // 首段没有任何分块回调，字节只随 `success` 一起到达。
  clock.advance(1_000)
  requester.calls[0]!.options.success({ statusCode: 206, data: zeros(1024 * 1024), header: {} })

  // 1 MiB / 1s = 1 MiB/s，剩余 9 秒，只按 1/3 估 ≈ 3 MiB：必须给整段留出完成余量。
  assert.equal(requester.calls.length, 2)
  const match = /^bytes=(\d+)-(\d+)$/.exec(requester.calls[1]!.options.header.range!)
  assert.ok(match)
  const start = Number(match[1])
  const length = Number(match[2]) - start + 1
  assert.equal(start, 1024 * 1024)
  assert.ok(length < 64 * 1024 * 1024, `不回调分块时不应直接取上限，实际 ${length}`)
  assert.ok(length >= 1024 * 1024, `段长不应低于下限，实际 ${length}`)

  // 到点结算首段字节；必须消费结果，避免留下未处理的拒绝。
  clock.advance(9_000)
  const fact = await outcome(operation) as { effectiveBytes: number }
  assert.equal(fact.effectiveBytes, 1024 * 1024)
})

test('download 直链到点用已完成段加在途段结算', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 3000, maxBytes: 10_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)
  clock.advance(200)
  requester.chunk(0, zeros(1500))
  clock.advance(1000)
  requester.chunk(0, zeros(500))
  // 时间窗先到：已收到的 2000 字节（含在途段）就是本次方向的有效样本。
  clock.advance(2000)
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 2000,
    elapsedMs: 1200,
  })
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('download 直链请求非 206（忽略 Range 回 200）不按段计数：首段即判无读数', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).download(LIMITS)
  clock.advance(100)
  requester.chunk(0, zeros(512))
  clock.advance(100)
  requester.chunk(0, zeros(512))
  clock.advance(100)
  // 200 说明直链主机没有接受 Range，读到的是整份文件，不能按段累计。
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(1024), header: {} })
  assert.ok((await outcome(operation)) instanceof Error)
})

test('download 直链 416 表示源已读完，用已完成段结算', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 100_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)
  clock.advance(100)
  requester.chunk(0, zeros(512))
  clock.advance(100)
  requester.chunk(0, zeros(512))
  clock.advance(100)
  requester.calls[0]!.options.success({ statusCode: 206, data: zeros(1024), header: {} })
  assert.equal(requester.calls.length, 2)
  clock.advance(100)
  // 下一段越过文件尾：直链回 416，源已读完，已完成的 1 KiB 就是有效样本。
  requester.calls[1]!.options.success({ statusCode: 416, data: new ArrayBuffer(0), header: {} })
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 1024,
    elapsedMs: 200,
  })
})

// 节点 `/download` 的最小下发正文（实测）：`size` 落在 (0, 10 MiB] 区间时节点一律回 10 MiB，
// 只有 `size` 缺失或为 0 才回八字节 `download`。段长因此从 10 MiB 起步。
const NODE_SEGMENT_MIN = 10 * 1024 * 1024

// 截止时间是单调时钟上的绝对时刻，夹具从 1000 起步，因此默认值对应约 4 秒的窗口。
function nodeLimits(overrides: Partial<{ deadlineMs: number, maxBytes: number }> = {}) {
  return { deadlineMs: 5000, maxBytes: 1024 * 1024 * 1024, ...overrides }
}

function requestedSize(url: string): number {
  const match = /\?size=(\d+)&/.exec(url)
  if (!match) {
    throw new Error(`节点请求必须带 ?size=<N>，实际 ${url}`)
  }
  return Number(match[1])
}

test('download 节点分段串行：首段 10 MiB，每段 success 后按本段速率重估下一段', async () => {
  const { clock, requester, instance } = adapter()
  const limits = nodeLimits()
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)

  // 节点认 `size` 不认 `Range`：首段取节点真正会下发的最小正文，不带直链的 Range 头。
  assert.equal(requester.calls.length, 1)
  const first = requester.calls[0]!
  assert.equal(requestedSize(first.options.url), NODE_SEGMENT_MIN)
  assert.equal(first.options.header.range, undefined)
  assert.equal(first.options.enableChunked, true)

  // 实测 10 MiB / 782 ms 一趟：这一段在窗口内跑得完，success 才会回来。
  clock.advance(782)
  first.options.success({ statusCode: 200, data: zeros(NODE_SEGMENT_MIN), header: {} })
  // 关键：一段成功后必须接续下一段，而不是等一次 10 GB 响应自然结束。
  assert.equal(requester.calls.length, 2)

  const second = requester.calls[1]!
  const size = requestedSize(second.options.url)
  // 段长 = 本段实测速率 × 剩余窗口 × 1/3 余量，钳在 [10 MiB, 64 MiB]。
  // 10 MiB / 782 ms ≈ 107 Mbps，剩余约 3.2 秒 → 明显大于首段的 10 MiB。
  assert.ok(size > NODE_SEGMENT_MIN, `下一段应按实测速率放大，实际 ${size}`)
  assert.ok(size <= 64 * 1024 * 1024, `段长不应超过上限，实际 ${size}`)

  clock.advance(1000)
  second.options.success({ statusCode: 200, data: zeros(size), header: {} })
  assert.equal(requester.calls.length, 3)

  // 第三段在窗口内没跑完：到点只用已完整返回的两段结算，不因末段未完成而全丢。
  clock.advance(limits.deadlineMs - clock.now())
  const fact = await outcome(operation) as { effectiveBytes: number, elapsedMs: number, direction: string }
  assert.equal(fact.direction, 'download')
  assert.equal(fact.effectiveBytes, NODE_SEGMENT_MIN + size)
  // 耗时取末个完成段的时刻，不是定时器实际触发时刻。
  assert.equal(fact.elapsedMs, 1782)
  assert.equal(requester.calls[2]!.aborted, 1)
})

test('download 节点不依赖 onChunkReceived：宿主只在 success 交付正文仍能产出读数', async () => {
  const clock = fakeClock()
  // 实测宿主行为：非 chunked 响应没有任何分块回调，字节随整段 `success` 一起到。
  const requester = fakeRequester({ chunked: false })
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, random: () => 0.5 })
  const limits = nodeLimits()
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)

  assert.equal(requester.calls[0]!.listeners.length, 0)
  clock.advance(800)
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(NODE_SEGMENT_MIN), header: {} })
  // 没有分块也能接续下一段：结算只认段完成。
  assert.equal(requester.calls.length, 2)
  const size = requestedSize(requester.calls[1]!.options.url)

  clock.advance(1000)
  requester.calls[1]!.options.success({ statusCode: 200, data: zeros(size), header: {} })
  clock.advance(limits.deadlineMs - clock.now())

  const fact = await outcome(operation) as { effectiveBytes: number }
  assert.ok(!(fact instanceof Error), '宿主不回调分块时节点下行仍必须产出读数')
  assert.equal(fact.effectiveBytes, NODE_SEGMENT_MIN + size)
})

test('download 节点首段跑不完时到点零字节即判无读数', async () => {
  const { clock, requester, instance } = adapter()
  const limits = nodeLimits({ deadlineMs: 4000 })
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)
  // 节点粒度固有限制：下行低于约 8.4 Mbps 时 10 MiB 首段在 10 秒内跑不完，该方向没有读数。
  clock.advance(3000)
  assert.ok((await outcome(operation)) instanceof Error)
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('download 节点正文优先于分块累计，八字节标记与非 200 均失败', async () => {
  const { clock, requester, instance } = adapter()
  const limits = nodeLimits({ maxBytes: 4096 })
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)
  clock.advance(100)
  requester.chunk(0, zeros(1024))
  clock.advance(50)
  requester.chunk(0, zeros(1024))
  clock.advance(100)
  // 宿主也可能既回调分块又在结束时给整段正文：两者取大，不重复计数。
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(4096), header: {} })
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    // 正文 4096 大于分块累计 2048：按正文结算，预算 4096 随即用满。
    effectiveBytes: 4096,
    elapsedMs: 250,
  })

  for (const response of [
    // 八字节存活标记：`size` 缺失或为 0 才有，不是吞吐样本。
    { statusCode: 200, data: ascii('download'), header: {} },
    { statusCode: 302, data: zeros(4096), header: { location: NODE_DOWNLOAD } },
    { statusCode: 200, data: undefined, header: {} },
  ]) {
    const { clock: stepClock, requester: stepRequester, instance: stepInstance } = adapter()
    const stepLimits = nodeLimits({ maxBytes: 100_000 })
    const step = stepInstance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, stepLimits).download(stepLimits)
    stepClock.advance(10)
    stepRequester.calls[0]!.options.success(response as never)
    assert.ok((await outcome(step)) instanceof Error)
  }
})

test('download 节点按预算封顶：剩余预算低于节点粒度仍按粒度请求，结算钳到预算', async () => {
  const { clock, requester, instance } = adapter()
  const limits = nodeLimits({ maxBytes: 4096 })
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)
  // 请求取节点粒度：更小的 `size` 也会被节点抬到 10 MiB，写 4096 只是让响应形状依赖服务端行为。
  assert.equal(requestedSize(requester.calls[0]!.options.url), NODE_SEGMENT_MIN)
  clock.advance(100)
  // 节点按 `size` 下发 10 MiB：多出预算的部分到点也是丢弃，结算按预算封顶。
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(NODE_SEGMENT_MIN), header: {} })
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 4096,
    elapsedMs: 100,
  })
})

test('download 节点到点用已收分块结算，并 abort 剩余流量', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 3000, maxBytes: 100_000 }
  const operation = instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, limits).download(limits)
  clock.advance(100)
  requester.chunk(0, zeros(512))
  clock.advance(1000)
  requester.chunk(0, zeros(512))
  clock.advance(2000)
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 1024,
    elapsedMs: 1100,
  })
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('download 到点仍零字节才判无读数，取消也 abort', async () => {
  const { clock, requester, instance } = adapter()
  const empty = instance.open(candidate(), identity, LIMITS).download(LIMITS)
  clock.advance(5000)
  assert.ok((await outcome(empty)) instanceof Error)
  assert.equal(requester.calls[0]!.aborted, 1)

  const { clock: cancelClock, requester: cancelRequester, instance: cancelInstance } = adapter()
  const cancelled = cancelInstance.open(candidate(), identity, LIMITS).download(LIMITS)
  cancelRequester.chunk(0, zeros(512))
  cancelClock.advance(100)
  cancelled.cancel()
  assert.ok((await outcome(cancelled)) instanceof Error)
  assert.equal(cancelRequester.calls[0]!.aborted, 1)
})

test('download 单块之后到点结算，耗时从该方向开始传输算起', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).download({ deadlineMs: 3000, maxBytes: 4096 })
  clock.advance(200)
  requester.chunk(0, zeros(1024))
  clock.advance(2800)
  // 窗口起点是本方向开始传输的时刻，而不是首块到达的时刻：首块后不再有字节也不会
  // 让分母归零，到点仍按已收字节与真实耗时结算。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 1024,
    elapsedMs: 200,
  })
})

test('upload 发送定长正文并校验 upload size:<N> 等于发送字节', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).upload(LIMITS)
  const call = requester.calls[0]!
  assert.equal(call.options.method, 'POST')
  assert.equal(call.options.url, `https://${HOST}:${PORT}/upload?r=0.5`)
  assert.equal(call.options.header['content-type'], 'application/octet-stream')
  assert.equal(call.options.data?.byteLength, LIMITS.maxBytes)
  assert.equal(call.options.enableChunked, false)

  clock.advance(400)
  call.options.success({ statusCode: 200, data: ascii(`upload size:${LIMITS.maxBytes}`), header: {} })
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'upload',
    validEnd: true,
    serverReceivedBytes: LIMITS.maxBytes,
    elapsedMs: 400,
    ackRound: identity.measurementRound,
  })
})

test('upload 回执不一致、-1、非 200、超时或取消均失败且不产生事实', async () => {
  const bodies = [
    { statusCode: 200, data: ascii('upload size:4095'), header: {} },
    { statusCode: 200, data: ascii('upload size:-1'), header: {} },
    { statusCode: 200, data: ascii('size 4096'), header: {} },
    { statusCode: 500, data: ascii(`upload size:${LIMITS.maxBytes}`), header: {} },
    { statusCode: 200, data: undefined, header: {} },
  ]
  for (const body of bodies) {
    const { clock, requester, instance } = adapter()
    const operation = instance.open(candidate(), identity, LIMITS).upload(LIMITS)
    clock.advance(10)
    requester.calls[0]!.options.success(body as never)
    assert.ok((await outcome(operation)) instanceof Error)
  }

  const { clock, requester, instance } = adapter()
  const timed = instance.open(candidate(), identity, LIMITS).upload(LIMITS)
  clock.advance(5000)
  assert.ok((await outcome(timed)) instanceof Error)
  assert.equal(requester.calls[0]!.aborted, 1)

  const { clock: cancelClock, requester: cancelRequester, instance: cancelInstance } = adapter()
  const cancelled = cancelInstance.open(candidate(), identity, LIMITS).upload(LIMITS)
  cancelClock.advance(100)
  cancelled.cancel()
  assert.ok((await outcome(cancelled)) instanceof Error)
  assert.equal(cancelRequester.calls[0]!.aborted, 1)
})

test('connection.close 中止在途请求并封存结果', async () => {
  const { clock, requester, instance } = adapter()
  const connection = instance.open(candidate(), identity, LIMITS)
  const operation = connection.download(LIMITS)
  clock.advance(10)
  connection.close()
  assert.equal(requester.calls[0]!.aborted, 1)
  // 迟到正文与回调都不能恢复已释放的结果。
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(1024), header: {} })
  assert.ok((await outcome(operation)) instanceof Error)
})

test('缺上传端点的候选不具备吞吐能力，open 不会发请求', async () => {
  const { requester, instance } = adapter()
  const partial = candidate({ upload: undefined })
  assert.equal(instance.authorize(partial), undefined)
  const connection = instance.open(partial, identity, LIMITS)
  await assert.rejects(connection.download(LIMITS).result)
  await assert.rejects(connection.upload(LIMITS).result)
  assert.equal(requester.calls.length, 0)
})

// 直链地址由部署方配置，可能落在任意主机：协议只由 `source` 决定，不看主机名。
const OTHER_DIRECT_DOWNLOAD = 'https://files.example.invalid/2026/ios/firmware/ios.ipsw'

// 下载源随批次（identity）下达，与候选无关：它不是候选字段，缺失就是解析/装配层的问题。
// 适配器只按收到的源分派协议，不做回退，也不由 socket 推导。
test('下载请求按响应级来源分派：直链走 Range、节点走 size，与节点同源检查无关', async () => {
  const directRun = adapter()
  directRun.instance.open(candidate(), { ...identity, download: downloadSource() }, LIMITS).download(LIMITS)
  assert.equal(directRun.requester.calls.length, 1)
  assert.equal(directRun.requester.calls[0]!.options.url, DIRECT)
  // 段长由预算封顶：探测段 1 MiB 大于 LIMITS 的 4096 字节预算，就取预算本身。
  expectRange(directRun.requester.calls[0]!.options.header, 0, LIMITS.maxBytes - 1)

  // 直链换一台主机仍是同一协议：走 Range 分段、只接受 206，不带节点的 `?size=`。
  const otherRun = adapter()
  const other = downloadSource({ url: OTHER_DIRECT_DOWNLOAD, hostname: 'files.example.invalid' })
  otherRun.instance.open(candidate(), { ...identity, download: other }, LIMITS).download(LIMITS)
  assert.equal(otherRun.requester.calls.length, 1)
  assert.equal(otherRun.requester.calls[0]!.options.url, OTHER_DIRECT_DOWNLOAD)
  assert.equal(otherRun.requester.calls[0]!.options.url.includes('size='), false)
  expectRange(otherRun.requester.calls[0]!.options.header, 0, LIMITS.maxBytes - 1)

  const nodeRun = adapter()
  nodeRun.instance.open(candidate(), { ...identity, download: nodeBatchSource(), candidateDownload: candidateDownload() }, LIMITS).download(LIMITS)
  assert.equal(nodeRun.requester.calls.length, 1)
  // 节点段长有下限：节点对更小的 `size` 也回 10 MiB，请求直接按粒度发。
  assert.equal(nodeRun.requester.calls[0]!.options.url, `${NODE_DOWNLOAD}?size=${NODE_SEGMENT_MIN}&r=0.5`)
  assert.equal(nodeRun.requester.calls[0]!.options.header.range, undefined)
})

test('request 同步抛错或宿主 fail 时按失败处理', async () => {
  const failing = createWechatMeasurementAdapter({
    clock: fakeClock(),
    request() {
      throw new Error('sync failure')
    },
    connectSocket: fakeConnectSocket().connectSocket,
  })
  assert.ok((await outcome(failing.open(candidate(), identity, LIMITS).download(LIMITS))) instanceof Error)

  const { requester, instance: hostFail } = adapter()
  const operation = hostFail.open(candidate(), identity, LIMITS).download(LIMITS)
  for (const call of [...requester.calls]) {
    rejectedRequest(call.options)
  }
  assert.ok((await outcome(operation)) instanceof Error)
})

test('候选层把适配器事实交给 measureCandidate 时只在回执一致时完成', async () => {
  // 这里只验证适配器返回的事实形状能过 readDirection 的同轮/字节校验。
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).upload(LIMITS)
  clock.advance(200)
  requester.calls[0]!.options.success({ statusCode: 200, data: ascii(`upload size:${LIMITS.maxBytes}`), header: {} })
  const fact = await outcome(operation)
  assert.ok(!(fact instanceof Error))
  const record = fact as Record<string, unknown>
  assert.equal(record.validEnd, true)
  assert.equal(record.ackRound, record.measurementRound)
  assert.equal(record.serverReceivedBytes, LIMITS.maxBytes)
  await setImmediate()
})

// 100 MiB 预算下的上传载荷：每段都是定长正文，段内复用同一 ArrayBuffer，峰值内存是段长。
// 用 3 MiB 段长代替默认 8 MiB，让用例不真的分配 100 MiB。
test('upload 按段发送定长正文并复用同一缓冲区，100 MiB 预算不会一次性分配', async () => {
  const clock = fakeClock()
  const requester = fakeRequester()
  const instance = createWechatMeasurementAdapter({
    clock,
    request: requester.request,
    uploadSegmentBytes: 3 * 1024 * 1024,
    random: () => 0.5,
  })
  const limits = { deadlineMs: 20_000, maxBytes: 100 * 1024 * 1024 }
  const operation = instance.open(candidate(), identity, limits).upload(limits)

  const segment = 3 * 1024 * 1024
  let index = 0
  while (index < requester.calls.length) {
    const call = requester.calls[index]!
    clock.advance(100)
    call.options.success({ statusCode: 200, data: ascii(`upload size:${call.options.data!.byteLength}`), header: {} })
    index++
  }

  const bodies = requester.calls.map(call => call.options.data!.byteLength)
  assert.equal(bodies.length, 34)
  assert.deepEqual(bodies.slice(0, 33), Array.from({ length: 33 }).fill(segment))
  assert.equal(bodies.at(-1), 100 * 1024 * 1024 - 33 * segment)
  // 整段复用同一个缓冲区：内存峰值是段长而不是整个预算；只有末段短于段长时才切一份。
  const fullSegments = requester.calls.slice(0, 33)
  assert.ok(fullSegments.every(call => call.options.data === fullSegments[0]!.options.data))
  assert.notEqual(requester.calls.at(-1)!.options.data, fullSegments[0]!.options.data)
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'upload',
    validEnd: true,
    serverReceivedBytes: 100 * 1024 * 1024,
    elapsedMs: 34 * 100,
    ackRound: identity.measurementRound,
  })
})

test('upload 到点用已完成段之和结算，在途段 abort 且不计入', async () => {
  const clock = fakeClock()
  const requester = fakeRequester()
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, uploadSegmentBytes: 4096, random: () => 0.5 })
  const limits = { deadlineMs: 5000, maxBytes: 100_000 }
  const operation = instance.open(candidate(), identity, limits).upload(limits)
  clock.advance(100)
  requester.calls[0]!.options.success({ statusCode: 200, data: ascii('upload size:4096'), header: {} })
  clock.advance(100)
  requester.calls[1]!.options.success({ statusCode: 200, data: ascii('upload size:4096'), header: {} })
  // 第三段在途时到点：只用两段回执结算。
  clock.advance(4800)
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'upload',
    validEnd: true,
    serverReceivedBytes: 8192,
    elapsedMs: 200,
    ackRound: identity.measurementRound,
  })
  assert.equal(requester.calls[2]!.aborted, 1)
})

test('upload 到点一段都没完成才判无读数', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).upload(LIMITS)
  clock.advance(5000)
  assert.ok((await outcome(operation)) instanceof Error)
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('upload 某段回执不一致即失败，不把前面成功的段当完整读数', async () => {
  const clock = fakeClock()
  const requester = fakeRequester()
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, uploadSegmentBytes: 4096, random: () => 0.5 })
  const limits = { deadlineMs: 5000, maxBytes: 12_288 }
  const operation = instance.open(candidate(), identity, limits).upload(limits)
  clock.advance(100)
  requester.calls[0]!.options.success({ statusCode: 200, data: ascii('upload size:4096'), header: {} })
  clock.advance(100)
  requester.calls[1]!.options.success({ statusCode: 200, data: ascii('upload size:4095'), header: {} })
  assert.ok((await outcome(operation)) instanceof Error)
})

// 慢上行（1 Mbps）下，固定 8 MiB 一段要 67 秒，10 秒窗口里一段都完不成，该方向只能判无读数。
// 生产态改为「首段取小值 + 按实测速率把每段钳到约 1.5 秒」，窗口内至少完成一次回执，
// 方向读数因此成立。注入段长的测试口径不受影响，见上面的定长分段用例。
test('慢上行下自适应段长让窗口内至少完成一次回执，而不是整段超时无读数', async () => {
  const clock = fakeClock()
  const requester = fakeRequester()
  const instance = createWechatMeasurementAdapter({ clock, request: requester.request, random: () => 0.5 })
  const limits = { deadlineMs: 10_000, maxBytes: 100 * 1024 * 1024 }
  const operation = instance.open(candidate(), identity, limits).upload(limits)

  // 1 Mbps = 125_000 B/s：每段按实发字节推进时钟，模拟链路把这一整段送完才回执。
  const bytesPerMs = 125
  let index = 0
  while (index < requester.calls.length && clock.now() < limits.deadlineMs) {
    const call = requester.calls[index]!
    const size = call.options.data!.byteLength
    clock.advance(Math.ceil(size / bytesPerMs))
    call.options.success({ statusCode: 200, data: ascii(`upload size:${size}`), header: {} })
    index++
  }

  const bodies = requester.calls.map(call => call.options.data!.byteLength)
  // 首段是小值：保证慢链路上也能有一次回执，而不是等一个跑不完的 8 MiB 段。
  assert.equal(bodies[0], 512 * 1024)
  // 之后按实测速率收敛到「约 1.5 秒一段」，不再用会跑不完的 8 MiB。
  assert.ok(bodies.slice(1).every(size => size <= 8 * 1024 * 1024))

  const settled = await outcome(operation)
  assert.ok(!(settled instanceof Error), '慢上行必须仍产出读数')
  const fact = settled as { serverReceivedBytes: number, elapsedMs: number }
  assert.ok(fact.serverReceivedBytes > 0)
  assert.equal(index >= 2, true, '窗口内应完成多次回执')
})
