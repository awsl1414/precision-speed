/* eslint-disable test/no-import-node-test -- 沿用仓库现有 Node 测试运行器。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { ascii, candidate, fakeClock, fakeConnectSocket, fakeRequester } from './fixture.ts'

// 直接走候选层真实代码路径：适配器返回的事实必须同时过同轮、同站、字节和截止校验。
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
    batch: { snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    profile: 'conservative',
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

  // 上传：宿主回执必须等于发送字节。短窗达上限会被候选层标 limited，这是预期口径。
  const upload = requester.calls[1]!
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
  requester.calls[0]!.options.success({ statusCode: 200, data: new ArrayBuffer(station.budget.downloadMaxBytes - 1), header: {} })
  await new Promise(resolve => setImmediate(resolve))
  clock.advance(300)
  requester.calls[1]!.options.success({ statusCode: 200, data: ascii('upload size:65535'), header: {} })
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

test('下载阶段到点未达上限时轮次判 timeout，适配器也 abort', async () => {
  const clock = fakeClock(1000)
  const requester = fakeRequester()
  const sockets = fakeConnectSocket()
  const adapter = createWechatMeasurementAdapter({ clock, request: requester.request, connectSocket: sockets.connectSocket })
  const station = candidate()
  const job = measureCandidate({
    // 预算把下载压到 500 ms，让「到点」先于「到量」发生。
    batch: { snapshotVersion: 'fixture-release-1', measurementRound: 'round-1', deadlineMs: 30_000, candidates: [station] },
    candidateId: station.id,
    clock,
    profile: 'conservative',
    adapterFor: () => adapter,
  })
  await new Promise(resolve => setImmediate(resolve))
  requester.chunk(0, new ArrayBuffer(1024))
  clock.advance(6000)
  assert.equal((await job.result).kind, 'timeout')
  assert.equal(requester.calls[0]!.aborted, 1)
})
