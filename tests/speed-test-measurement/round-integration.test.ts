import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, downloadSource, fakeClock, fakeConnectSocket, fakeRequester } from './fixture.ts'

// 直接走候选层真实代码路径：适配器返回的事实必须同时过同轮、同站、字节和截止校验。
// 下行默认四条连接并行，所以一次下载会先登记 4 个 GET，上传排在第 5 位。
const DOWNLOAD_LANES = 4
function rig(requestBytes = 65536) {
  const clock = fakeClock(1000)
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({
    clock,
    request: requester.request,
    connectSocket: sockets.connectSocket,
    random: () => 0.25,
  })
  const station = candidate()
  const job = measureCandidate({
    batch: { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    adapterFor: id => id === station.adapterId ? adapter : undefined,
  })
  return { clock, requester, sockets, job, station, requestBytes }
}

test('候选层收到真实适配器事实：下载达上限、上传回执一致才 complete', async () => {
  const { clock, requester, job } = rig()
  await new Promise(resolve => setImmediate(resolve))
  // 下载：分块到 65536 预算后 abort，事实字节等于 maxBytes。
  const download = requester.calls[0]!
  assert.equal(download.options.method, 'GET')
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(32768))
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(32768))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(download.aborted, 1)
  // 达到预算时其余连接也必须停下，否则尾量会白耗用户流量。
  assert.deepEqual(requester.calls.slice(0, DOWNLOAD_LANES).map(call => call.aborted), Array.from({ length: DOWNLOAD_LANES }).fill(1))

  // 上传：宿主回执必须等于发送字节。短窗达上限会被候选层标 limited，这是预期口径。
  const upload = requester.calls[DOWNLOAD_LANES]!
  assert.equal(upload.options.method, 'POST')
  clock.advance(300)
  upload.options.success({ statusCode: 200, data: ascii('upload size:65536'), header: {} })
  const outcome = await job.result
  assert.deepEqual(outcome, {
    kind: 'complete',
    download: { bytes: 65536, elapsedMs: 100, limited: true },
    upload: { bytes: 65536, elapsedMs: 300, limited: true },
  })
})

test('回执不一致时上传失败，轮次只得到 partial 而不是伪造成功', async () => {
  const { clock, requester, job, station } = rig()
  await new Promise(resolve => setImmediate(resolve))
  // 用低于上限、但有效结束的下载，避免达到上限时适配器主动 abort 而跳过上传阶段。
  clock.advance(100)
  // 四条连接各自的正文合计 65535（预算 65536 少一字节），所以读数不是达上限样本。
  const bodies = [16384, 16384, 16384, 16383]
  for (const [index, bytes] of bodies.entries()) {
    requester.calls[index]!.options.success({ statusCode: 200, data: new ArrayBuffer(bytes), header: {} })
  }
  await new Promise(resolve => setImmediate(resolve))
  clock.advance(300)
  requester.calls[DOWNLOAD_LANES]!.options.success({ statusCode: 200, data: ascii('upload size:65535'), header: {} })
  assert.deepEqual(await job.result, {
    kind: 'partial',
    reason: 'failed',
    download: { bytes: station.budget.downloadMaxBytes - 1, elapsedMs: 100, limited: false },
  })
})

test('取消后适配器封存结果，轮次不产出方向事实', async () => {
  const { clock, requester, job } = rig()
  await new Promise(resolve => setImmediate(resolve))
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(1024))
  job.cancel()
  assert.equal((await job.result).kind, 'cancelled')
  assert.equal(requester.calls[0]!.aborted, 1)
})

test('下载到点未达上限时用窗口内已收字节结算，轮次不再判 timeout', async () => {
  const clock = fakeClock(1000)
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({ clock, request: requester.request, connectSocket: sockets.connectSocket })
  // 预算把两个方向都压到 500 ms，让「到点」先于「到量」发生。
  const base = candidate()
  const station = candidate({ budget: { ...base.budget, downloadMaxMs: 500, uploadMaxMs: 500 } })
  const job = measureCandidate({
    batch: { download: downloadSource(), snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    adapterFor: () => adapter,
  })
  await new Promise(resolve => setImmediate(resolve))
  clock.advance(100)
  requester.chunk(0, new ArrayBuffer(1024))
  clock.advance(200)
  requester.chunk(0, new ArrayBuffer(1024))
  // 下载窗口 500 ms 到点：已收 2048 字节就是有效样本，剩余流量 abort。
  clock.advance(200)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requester.calls[0]!.aborted, 1)

  // 上传窗口同样 500 ms 且没有任何段完成：这一段才是无读数，轮次降为 partial。
  clock.advance(500)
  const result = await job.result
  assert.equal(result.kind, 'partial')
  if (result.kind !== 'partial') {
    throw new Error('missing partial')
  }
  assert.deepEqual(result.download, { bytes: 2048, elapsedMs: 200, limited: false })
  assert.equal(result.reason, 'timeout')
})
