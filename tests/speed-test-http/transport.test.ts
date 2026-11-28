import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目用 Node 自带运行器执行固定样本，无需增加测试依赖。
import { test } from 'node:test'
import { getSpeedTestTrafficLimits } from '../../src/features/speed-test/index.ts'
import { createHttpSpeedTestTransport, SPEED_TEST_METHODS } from '../../src/platform/speed-test/index.ts'
import { CONTEXT, harness, KIB, ORIGIN, responseHeaders, textBytes, transportManifest } from './fixture.ts'

function setup() {
  const host = harness()
  const { readCandidates } = createHttpSpeedTestTransport(host.deps, transportManifest())
  const [candidate] = readCandidates()
  assert.ok(candidate.profiles.wifi && candidate.profiles.conservative)
  return { ...host, candidate, channel: candidate.profiles.conservative.channel }
}

test('清单默认关闭，并拒绝未批准或预算和协议不符的启用项', () => {
  const host = harness()
  assert.deepEqual(createHttpSpeedTestTransport(host.deps).readCandidates(), [])

  const invalid = [
    'http://speed.fixture.example:8080',
    'https://speed.fixture.example:443',
    'https://speed.fixture.example:65536',
    'https://speed.fixture.example/path',
    'https://speed.fixture.example:8080#redirect',
    'https://user@speed.fixture.example:8080',
    'https://1.2.3.4:8080',
    'https://localhost:8080',
    'https://speed.fixture.example\n',
  ]
  for (const origin of invalid) {
    const manifest = transportManifest()
    const candidate = { ...manifest.nodes[0], origin }
    const input = { ...manifest, requestOrigins: [origin], nodes: [candidate] }
    assert.deepEqual(createHttpSpeedTestTransport(host.deps, input).readCandidates(), [], origin)
  }

  const manifest = transportManifest()
  const { nodes: [node] } = manifest
  const alternatives = [
    { ...node, enabled: false },
    { ...node, approval: '' },
    { ...node, origin: 'https://speed.fixture.example' },
    { ...node, origin: 'https://speed.fixture.example:8088' },
    { ...node, protocol: 'speedtest-cn-fixed-v1' },
    {
      ...node,
      profiles: { conservative: { ...node.profiles.conservative, maxDownloadResponseBytes: 10 * 1024 * KIB } },
    },
    { ...node, endpoints: { ...node.endpoints, upload: { ...node.endpoints.upload, receipt: '' } } },
    { ...node, endpoints: { ...node.endpoints, download: { ...node.endpoints.download, path: '//other.example/d' } } },
    { ...node, endpoints: { ...node.endpoints, download: { ...node.endpoints.download, path: '/%2e%2e/download' } } },
    { ...node, endpoints: { ...node.endpoints, download: { ...node.endpoints.download, cacheBusterParam: 'size' } } },
    { ...node, endpoints: { ...node.endpoints, ping: { ...node.endpoints.ping, maxResponseBytes: 4097 } } },
  ]
  for (const value of alternatives) {
    assert.deepEqual(createHttpSpeedTestTransport(host.deps, { ...manifest, nodes: [value] }).readCandidates(), [])
  }
  const { readCandidates } = createHttpSpeedTestTransport(host.deps, { ...manifest, nodes: [node, node] })
  assert.deepEqual(readCandidates(), [])
  assert.deepEqual(host.calls, [])
})

test('候选快照固定清单顺序和值，仅公开通过校验的档位', () => {
  const host = harness()
  const manifest = transportManifest()
  const [node] = manifest.nodes
  const input = {
    ...manifest,
    nodes: [
      { ...node, nodeId: 'z-node', origin: ORIGIN },
      {
        ...node,
        nodeId: 'a-node',
        origin: ORIGIN,
        profiles: {
          wifi: { ...node.profiles.wifi, verification: { ios: 'fixture-ios', android: '' } },
          conservative: node.profiles.conservative,
        },
      },
    ],
  }
  const { readCandidates } = createHttpSpeedTestTransport(host.deps, input)
  input.nodes[0].label = '已修改'
  node.endpoints.ping.path = '/changed'
  const candidates = readCandidates()
  assert.ok(Object.isFrozen(candidates))
  assert.deepEqual(candidates.map(({ nodeId }) => nodeId), ['z-node', 'a-node'])
  assert.equal(candidates[0].label, '昆山教育网测试替身')
  assert.equal(candidates[1].profiles.wifi, undefined)
  assert.equal(candidates[0].profiles.wifi?.methodId, SPEED_TEST_METHODS.wifi.methodId)
  assert.equal(candidates[1].profiles.conservative?.methodId, SPEED_TEST_METHODS.conservative.methodId)
  assert.equal(candidates[1].profiles.conservative?.channel.id, 'a-node')
})

test('v1 版本化步长和协议上限与核心的两档流量口径相符', () => {
  for (const [networkType, method] of [
    ['wifi', SPEED_TEST_METHODS.wifi],
    ['unknown', SPEED_TEST_METHODS.conservative],
  ] as const) {
    assert.deepEqual(getSpeedTestTrafficLimits(networkType), {
      downloadBytes: method.downloadStepBytes + method.maxDownloadBytes,
      uploadBytes: method.uploadStepBytes + method.maxUploadBytes,
    })
  }
})

test('轻量与传输取完整回调耗时，上传送出原始合成字节', async () => {
  const host = setup()
  const { channel } = host
  const ping = channel.ping(CONTEXT)
  const [hello] = host.calls
  assert.match(hello.options.url, /:8080\/hello\?_=[a-z\d.]+$/)
  assert.equal(hello.options.redirect, 'manual')
  assert.equal(hello.options.enableCache, false)
  assert.equal(hello.options.enableProfile, false)
  assert.equal(hello.options.responseType, 'arraybuffer')
  assert.equal(hello.options.dataType, 'other')
  assert.equal(hello.options.timeout, 1200)
  assert.equal(hello.options.method, 'GET')
  assert.equal(hello.options.data, undefined)
  assert.equal(hello.options.header['accept-encoding'], 'identity')
  assert.match(hello.options.header['cache-control'], /no-cache/)
  hello.headers(responseHeaders(6))
  hello.success(textBytes('hello\n'), responseHeaders(6))
  assert.deepEqual(await ping.promise, { elapsedMs: 0 })

  const download = channel.download(64 * KIB, CONTEXT)
  const file = host.calls[1]
  assert.match(file.options.url, /:8080\/download\?size=65536&_=[a-z\d.]+$/)
  assert.notEqual(hello.options.url.split('_=')[1], file.options.url.split('_=')[1])
  assert.ok(!file.options.url.includes(CONTEXT.roundId))
  const binaryHeaders = responseHeaders(64 * KIB, 'Application/Octet-Stream')
  host.advance(15)
  file.headers(binaryHeaders, 200)
  host.advance(85)
  file.success(new ArrayBuffer(64 * KIB), { ...binaryHeaders, 'content-encoding': 'identity' })
  assert.deepEqual(await download.promise, { elapsedMs: 100, bytes: 64 * KIB })

  const upload = channel.upload(32 * KIB, CONTEXT)
  const receipt = host.calls[2]
  assert.equal(receipt.options.url, `${ORIGIN}/upload`)
  assert.equal(receipt.options.method, 'POST')
  assert.equal(receipt.options.header['content-type'], 'application/octet-stream')
  assert.ok(receipt.options.data instanceof ArrayBuffer)
  assert.equal(receipt.options.data.byteLength, 32 * KIB)
  assert.deepEqual(Array.from(new Uint8Array(receipt.options.data, 0, 3)), [0x00, 0x80, 0xFF])
  host.advance(15)
  receipt.success(textBytes('size=32768\n'), responseHeaders(11), 201)
  assert.deepEqual(await upload.promise, { elapsedMs: 15, bytes: 32 * KIB })
  assert.equal(host.pendingTimers(), 0)
  assert.ok(host.calls.every(call => !call.hasHeaderListener))
})

test('档位步长、最大响应和剩余预算超限时无请求', async () => {
  const host = setup()
  const { channel } = host
  const context = { ...CONTEXT, remainingBytes: 64 * KIB - 1 }
  const samples = [
    channel.download(0, CONTEXT),
    channel.download(64 * KIB + 1, CONTEXT),
    channel.download(64 * KIB, context),
    channel.download(2 * 1024 * KIB + 64 * KIB, CONTEXT),
    channel.upload(64 * KIB, context),
    channel.upload(2 * 1024 * KIB, CONTEXT),
    channel.upload(Number.NaN, CONTEXT),
  ]
  await Promise.all(samples.map(sample => assert.rejects(sample.promise, { kind: 'protocol' })))
  assert.deepEqual(host.calls, [])
})

test('响应头拒绝跳转、错误状态、固定下载、缓存、压缩和错误媒体类型', async () => {
  const good = responseHeaders(64 * KIB, 'application/octet-stream')
  const variants = [
    { statusCode: 302, header: good, kind: 'http' },
    { statusCode: 429, header: good, kind: 'http' },
    { header: { ...good, Location: 'https://elsewhere.example/' }, kind: 'http' },
    { header: { ...good, 'Content-Range': 'bytes 0-65535/65536' }, kind: 'http' },
    { header: { ...good, 'Content-Length': String(10 * 1024 * KIB) }, kind: 'protocol' },
    { header: { ...good, 'Content-Length': '65536, 65536' }, kind: 'protocol' },
    { header: { ...good, 'content-length': '65536' }, kind: 'protocol' },
    { header: { 'Content-Type': good['Content-Type'] }, kind: 'protocol' },
    { header: { ...good, 'Content-Type': 'text/html' }, kind: 'protocol' },
    { header: { ...good, 'Content-Encoding': 'gzip' }, kind: 'protocol' },
    { header: { ...good, 'Transfer-Encoding': 'chunked' }, kind: 'protocol' },
    { header: { ...good, Age: '4' }, kind: 'protocol' },
    { header: { ...good, 'X-Cache': 'TCP_HIT from proxy' }, kind: 'protocol' },
    { header: { ...good, 'CF-Cache-Status': 'HIT' }, kind: 'protocol' },
  ]
  for (const { header, statusCode, kind } of variants) {
    const host = setup()
    const request = host.channel.download(64 * KIB, CONTEXT)
    const [call] = host.calls
    call.headers(header, statusCode)
    assert.equal(call.aborts, 1, JSON.stringify(header))
    call.success(new ArrayBuffer(64 * KIB), good)
    request.abort()
    await assert.rejects(request.promise, { kind })
    assert.equal(call.aborts, 1)
    assert.equal(host.pendingTimers(), 0)
  }
})

test('终态重新校验状态、头和实际字节，轻量正文及上传回执必须完整匹配', async () => {
  const host = setup()
  const good = responseHeaders(64 * KIB, 'application/octet-stream')
  const downloads = [
    { data: new ArrayBuffer(64 * KIB), header: good, statusCode: 206, kind: 'http' },
    { data: new Uint8Array(64 * KIB), header: good, kind: 'protocol' },
    { data: new ArrayBuffer(64 * KIB - 1), header: good, kind: 'protocol' },
    { data: new ArrayBuffer(64 * KIB + 1), header: good, kind: 'protocol' },
    { data: new ArrayBuffer(64 * KIB), header: { ...good, Age: '1' }, kind: 'protocol' },
  ]
  for (const { data, header, statusCode, kind } of downloads) {
    const sample = host.channel.download(64 * KIB, CONTEXT)
    const call = host.calls[host.calls.length - 1]
    call.headers(good, 200)
    call.success(data, header, statusCode)
    await assert.rejects(sample.promise, { kind })
  }
  const ping = host.channel.ping(CONTEXT)
  host.calls[host.calls.length - 1].success(textBytes('login!'), responseHeaders(6))
  await assert.rejects(ping.promise, { kind: 'protocol' })
  for (const text of ['', 'size=32767\n', 'size=32768', 'size=32768\r\n', 'size=032768\n', 'upload size:32768', 'size=32768\na']) {
    const sample = host.channel.upload(32 * KIB, CONTEXT)
    const data = textBytes(text)
    host.calls[host.calls.length - 1].success(data, responseHeaders(data.byteLength), 201)
    await assert.rejects(sample.promise, { kind: 'protocol' }, text)
  }
})

test('取消、超时、同步完成和迟到回调均只结算一次', async () => {
  const host = setup()
  const aborted = host.channel.ping(CONTEXT)
  const [call] = host.calls
  aborted.abort()
  aborted.abort()
  call.success(textBytes('hello\n'), responseHeaders(6))
  await assert.rejects(aborted.promise, { kind: 'aborted' })

  const expired = host.channel.ping({ ...CONTEXT, timeoutMs: 10 })
  host.advance(10)
  await assert.rejects(expired.promise, { kind: 'timeout' })
  assert.equal(host.calls[1].aborts, 1)
  assert.equal(host.pendingTimers(), 0)

  const late = host.channel.ping({ ...CONTEXT, timeoutMs: 10 })
  host.advance(10, false)
  host.calls[2].success(textBytes('hello\n'), responseHeaders(6))
  await assert.rejects(late.promise, { kind: 'timeout' })
  assert.equal(host.calls[2].aborts, 1)

  const sync = createHttpSpeedTestTransport({
    ...host.deps,
    request(options) {
      const task = host.deps.request(options)
      options.success({ data: textBytes('hello\n'), statusCode: 200, header: responseHeaders(6) })
      options.fail({ errMsg: 'request:fail timeout' })
      options.complete()
      return task
    },
  }, transportManifest()).readCandidates()[0].profiles.wifi?.channel
  assert.ok(sync)
  const result = sync.ping(CONTEXT)
  assert.deepEqual(await result.promise, { elapsedMs: 0 })
  result.abort()
  assert.equal(host.calls[3].aborts, 0)
  assert.equal(host.calls[3].hasHeaderListener, false)
  assert.equal(host.pendingTimers(), 0)
})

test('同步协议错误延后调用 abort，宿主失败保留分类', async () => {
  const host = harness()
  const sync = createHttpSpeedTestTransport({
    ...host.deps,
    request(options) {
      const task = host.deps.request(options)
      options.success({ data: textBytes('hello\n'), statusCode: 302, header: responseHeaders(6) })
      options.complete()
      return task
    },
  }, transportManifest()).readCandidates()[0].profiles.wifi?.channel
  assert.ok(sync)
  await assert.rejects(sync.ping(CONTEXT).promise, { kind: 'http' })
  assert.equal(host.calls[0].aborts, 1)

  const asyncHost = setup()
  const samples = [
    { errMsg: 'request:fail net::ERR_CONNECTION_TIMED_OUT', kind: 'timeout' },
    { errMsg: 'request:fail TLS handshake failed', kind: 'network' },
    { errMsg: 'request:fail net::ERR_ABORTED', kind: 'aborted' },
  ]
  for (const { errMsg, kind } of samples) {
    const request = asyncHost.channel.ping(CONTEXT)
    const call = asyncHost.calls[asyncHost.calls.length - 1]
    call.options.fail({ errMsg })
    call.options.complete()
    await assert.rejects(request.promise, { kind })
    assert.equal(call.aborts, 0)
  }
})
