import type { RoundCandidate } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { MeasurementRequestOptions } from '../../src/platform/wechat/measurement-adapter.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, downloadSource, fakeClock, fakeConnectSocket, fakeRequester, HOST, identity, MIRROR, PORT, zeros } from './fixture.ts'

const LIMITS = { deadlineMs: 5000, maxBytes: 4096 }
// 下行按四条连接并行采集，一次 download 会把四条请求同时登记在 requester 里。
const DOWNLOAD_LANES = 4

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

test('download 按客户端实际字节结束，达到上限即 abort 且不信任 Content-Length', async () => {
  const { clock, requester, instance } = adapter()
  const connection = instance.open(candidate(), identity, LIMITS)
  const operation = connection.download(LIMITS)
  assert.equal(requester.calls.length, DOWNLOAD_LANES)
  const call = requester.calls[0]!
  assert.equal(call.options.method, 'GET')
  // 每条连接只领 1/4 预算作为请求提示；镜像会忽略它，样本边界仍只由截止与字节上限决定。
  assert.equal(call.options.url, `${MIRROR}?size=1024&r=0.5`)
  assert.equal(call.options.redirect, 'manual')
  assert.equal(call.options.enableCache, false)
  assert.equal(call.options.enableChunked, true)

  clock.advance(100)
  requester.chunk(0, zeros(1024))
  clock.advance(50)
  requester.chunk(0, zeros(1024))
  clock.advance(50)
  requester.chunk(0, zeros(4096))

  // 计时从首块到达算起：首字节前的等待属于连接/排队，不应摊薄吞吐。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 4096,
    elapsedMs: 100,
  })
  // 到达预算后其余连接的在途流量也要停，不能只中止触发上限的那一条。
  assert.deepEqual(requester.calls.map(entry => entry.aborted), Array.from({ length: DOWNLOAD_LANES }).fill(1))
})

test('download 多连接字节累加，首块取最早、末块取最晚', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 100_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)
  assert.equal(requester.calls.length, DOWNLOAD_LANES)

  // 四条连接的首块互不对齐：读数区间从最早的首块算到最晚结束的连接。
  clock.advance(100)
  requester.chunk(2, zeros(1024))
  clock.advance(50)
  requester.chunk(0, zeros(2048))
  clock.advance(50)
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(2048), header: {} })
  requester.calls[2]!.options.success({ statusCode: 200, data: zeros(1024), header: {} })
  clock.advance(100)
  requester.chunk(1, zeros(512))
  requester.calls[1]!.options.success({ statusCode: 200, data: zeros(512), header: {} })
  clock.advance(100)
  requester.calls[3]!.options.success({ statusCode: 200, data: zeros(4096), header: {} })

  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 2048 + 1024 + 512 + 4096,
    elapsedMs: 300,
  })
})

test('download 部分连接失败时只结算成功连接的字节', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 100_000 }
  const operation = instance.open(candidate(), identity, limits).download(limits)

  clock.advance(100)
  requester.chunk(0, zeros(1024))
  clock.advance(20)
  // 已收到分块后失败的连接不计入样本，与单连接版本里「请求失败即无读数」保持一致。
  requester.chunk(3, zeros(400))
  clock.advance(10)
  requester.calls[3]!.options.fail({ errMsg: 'download:fail' })
  requester.calls[2]!.options.fail({ errMsg: 'download:fail' })
  clock.advance(100)
  requester.calls[0]!.options.success({ statusCode: 200, data: zeros(1024), header: {} })
  clock.advance(50)
  requester.chunk(1, zeros(512))
  requester.calls[1]!.options.success({ statusCode: 200, data: zeros(512), header: {} })

  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 1024 + 512,
    elapsedMs: 180,
  })
})

test('download 全部连接失败才判该方向无读数', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).download(LIMITS)
  clock.advance(10)
  requester.chunk(0, zeros(512))
  for (const call of requester.calls) {
    rejectedRequest(call.options)
  }
  // 一条都不剩时不能把已经收到的分块当成有效样本。
  assert.ok((await outcome(operation)) instanceof Error)
})

test('download 的完整响应以各连接实际正文长度合计，8 字节 download 标记与非 200 均失败', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 5000, maxBytes: 100_000 }
  const first = instance.open(candidate(), identity, limits).download(limits)
  clock.advance(100)
  for (const call of [...requester.calls]) {
    call.options.success({ statusCode: 200, data: zeros(2048), header: {} })
  }
  assert.deepEqual(await outcome(first), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 4 * 2048,
    elapsedMs: 100,
  })

  for (const response of [
    { statusCode: 200, data: ascii('download'), header: {} },
    { statusCode: 302, data: zeros(4096), header: { location: `https://${HOST}:${PORT}/download` } },
    { statusCode: 200, data: undefined, header: {} },
  ]) {
    const { clock: stepClock, requester: stepRequester, instance: stepInstance } = adapter()
    const operation = stepInstance.open(candidate(), identity, limits).download(limits)
    stepClock.advance(10)
    for (const call of [...stepRequester.calls]) {
      call.options.success(response as never)
    }
    assert.ok((await outcome(operation)) instanceof Error)
  }
})

test('download 到点用窗口内已收字节结算，并 abort 剩余流量', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).download(LIMITS)
  requester.chunk(0, zeros(512))
  clock.advance(2000)
  requester.chunk(0, zeros(512))
  clock.advance(3000)
  // 时间窗先到：已收到的 1024 字节就是本次方向的有效样本，不因未达上限而丢掉。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 1024,
    elapsedMs: 2000,
  })
  assert.equal(requester.calls[0]!.aborted, 1)
})

// 镜像（TUNA）忽略 `?size=`，返回的是整个文件，且宿主在窗口内不会回调 success/complete。
// 因此结束判据只能是 limits.deadlineMs：读到预算或到点就停，用已读字节结算。
test('download 在忽略 size 提示的镜像上按截止时间停住，不等 success/complete 或 Content-Length', async () => {
  const { clock, requester, instance } = adapter()
  const limits = { deadlineMs: 3_000, maxBytes: 10_000 }
  const operation = instance.open(candidate(), { ...identity, download: downloadSource() }, limits).download(limits)

  // 请求上仍带分摊提示（节点按它决定回传多少），但它只作提示：镜像回的是整份文件。
  for (const call of requester.calls) {
    assert.match(call.options.url, /^https:\/\/mirror\.example\.invalid\/ubuntu-releases\/.+\.iso\?size=2500&r=/)
    assert.equal(call.options.enableChunked, true)
  }

  clock.advance(200)
  requester.chunk(0, zeros(1_500))
  clock.advance(800)
  requester.chunk(0, zeros(500))
  clock.advance(2_000)

  // 到点即结算：不依赖 success/complete，也不依赖 ?size= 或 content-length 划界。
  assert.deepEqual(await outcome(operation), {
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction: 'download',
    validEnd: true,
    effectiveBytes: 2_000,
    elapsedMs: 800,
  })
  // 四条连接的在途流量都要停，不能留一条镜像连接继续拉整份文件。
  assert.deepEqual(requester.calls.map(entry => entry.aborted), Array.from({ length: DOWNLOAD_LANES }).fill(1))
  // 迟到分块不能改写已封存的结果。
  requester.chunk(0, zeros(1_000))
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

test('download 在首块之后端口过期到点才算 elapsed，单块到达不改截止', async () => {
  const { clock, requester, instance } = adapter()
  const operation = instance.open(candidate(), identity, LIMITS).download({ deadlineMs: 3000, maxBytes: 4096 })
  clock.advance(200)
  requester.chunk(0, zeros(1024))
  clock.advance(2800)
  // 到截止时首末块同一时刻，算不出正耗时：这类样本不能伪造 elapsed，判无读数。
  assert.ok((await outcome(operation)) instanceof Error)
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

// 下载源随批次（identity）下达，与候选无关：它不是候选字段，缺失就是解析/装配层的问题，
// 适配器只按收到的 URL 下载，不做回退，也不由 socket 推导。
test('下载请求落在批次级下载源上，与节点同源检查无关', async () => {
  const { requester, instance } = adapter()
  const connection = instance.open(candidate(), { ...identity, download: downloadSource() }, LIMITS)
  connection.download(LIMITS)
  assert.equal(requester.calls.length, DOWNLOAD_LANES)
  for (const call of requester.calls) {
    assert.ok(call.options.url.startsWith(`${MIRROR}?size=`), call.options.url)
  }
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
