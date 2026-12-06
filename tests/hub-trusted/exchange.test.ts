import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeUtf8,
  encodeUtf8,
  exchangeWechat,
  parseJsonStrict,
} from '../../src/platform/wechat/hub-exchange.ts'
import { readHostPlatform, redirectOptionForHost } from '../../src/platform/wechat/request.ts'

const URL_BASE = 'https://hub.example.invalid/api/v1/apps/ps-a/sessions'

interface Call {
  url: string
  method: string
  header: Record<string, string>
  data: ArrayBuffer | undefined
  redirect: 'manual' | undefined
  redirectOptionPresent: boolean
  enableCache: boolean
  enableProfile: boolean
  timeout: number
  success: (response: { statusCode: number, data: unknown, header: Record<string, unknown> }) => void
  fail: (error: { errMsg: string }) => void
}

function fakeRequest() {
  const calls: Call[] = []
  let aborted = 0
  const request: WechatRequest = (options) => {
    calls.push({
      url: options.url,
      method: options.method,
      header: options.header,
      data: options.data,
      redirect: options.redirect,
      redirectOptionPresent: 'redirect' in options,
      enableCache: options.enableCache,
      enableProfile: options.enableProfile,
      timeout: options.timeout,
      success: response => options.success(response),
      fail: error => options.fail(error),
    })
    return {
      abort() {
        aborted += 1
      },
      onHeadersReceived() {},
      offHeadersReceived() {},
    }
  }
  return {
    request,
    calls,
    get aborted() {
      return aborted
    },
  }
}

test('交换使用精确目标、禁跳转、无缓存、无凭据并限体', async () => {
  const fake = fakeRequest()
  const exchange = exchangeWechat({
    url: URL_BASE,
    method: 'POST',
    header: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    maxResponseBytes: 1024,
    timeoutMs: 5000,
  }, { request: fake.request })

  const call = fake.calls[0]!
  assert.equal(call.url, URL_BASE)
  assert.equal(call.method, 'POST')
  assert.equal(call.redirect, 'manual')
  assert.equal(call.enableCache, false)
  assert.equal(call.enableProfile, false)
  assert.equal(call.timeout, 5000)
  assert.deepEqual(call.header, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  assert.equal(Object.keys(call.header).some(name => /authorization|cookie/i.test(name)), false)

  call.success({ statusCode: 201, data: new ArrayBuffer(2), header: { 'x-request-id': 'r1' } })
  const response = await exchange.result
  assert.equal(response.status, 201)
  assert.equal(response.headers['x-request-id'], 'r1')
  assert.equal(response.body.byteLength, 2)
})

test('未显式给预算时一律取统一默认值 31000ms', async () => {
  const fake = fakeRequest()
  const exchange = exchangeWechat({
    url: URL_BASE,
    method: 'GET',
    header: {},
    maxResponseBytes: 1024,
  }, { request: fake.request })
  // 这个数值是跨仓约定：必须严格大于 Hub 的 30000ms 服务端天花板，来源只有
  // `platform/wechat/hub-timeout.ts` 一处。
  assert.equal(fake.calls[0]!.timeout, 31_000)
  exchange.cancel()
  await assert.rejects(exchange.result)
})

test('PUT 与 DELETE 方法透传，开发者工具追加的 _wx_redirect 被剥离', async () => {
  const fake = fakeRequest()
  const exchange = exchangeWechat({
    url: `${URL_BASE}/current?_wx_redirect=manual`,
    method: 'PUT',
    header: { 'Cache-Control': 'no-store' },
    maxResponseBytes: 1024,
  }, { request: fake.request })
  assert.equal(fake.calls[0]!.method, 'PUT')
  assert.equal(fake.calls[0]!.url, `${URL_BASE}/current`)
  exchange.cancel()
  await assert.rejects(exchange.result)

  const fake2 = fakeRequest()
  const del = exchangeWechat({
    url: `${URL_BASE}/current`,
    method: 'DELETE',
    header: { 'Cache-Control': 'no-store' },
    maxResponseBytes: 1024,
  }, { request: fake2.request })
  assert.equal(fake2.calls[0]!.method, 'DELETE')
  del.cancel()
  await assert.rejects(del.result)
})

test('超出限体的响应与主机失败都拒绝', async () => {
  const fake = fakeRequest()
  const tooBig = exchangeWechat({ url: URL_BASE, method: 'GET', header: {}, maxResponseBytes: 4 }, { request: fake.request })
  fake.calls[0]!.success({ statusCode: 200, data: new ArrayBuffer(5), header: {} })
  await assert.rejects(tooBig.result)

  const fake2 = fakeRequest()
  const failed = exchangeWechat({ url: URL_BASE, method: 'GET', header: {}, maxResponseBytes: 4 }, { request: fake2.request })
  fake2.calls[0]!.fail({ errMsg: 'request:fail' })
  await assert.rejects(failed.result, /request:fail/)
})

test('cancel 主动中止原生任务并拒绝结果', async () => {
  const fake = fakeRequest()
  const exchange = exchangeWechat({ url: URL_BASE, method: 'GET', header: {}, maxResponseBytes: 4 }, { request: fake.request })
  exchange.cancel()
  await assert.rejects(exchange.result, /cancelled/)
  assert.equal(fake.aborted, 1)
  // 迟到回调不能改变已封存的结果。
  fake.calls[0]!.success({ statusCode: 200, data: new ArrayBuffer(1), header: {} })
  await assert.rejects(exchange.result, /cancelled/)
})

test('超时到点主动中止', async () => {
  const fake = fakeRequest()
  const exchange = exchangeWechat({ url: URL_BASE, method: 'GET', header: {}, maxResponseBytes: 4, timeoutMs: 1 }, { request: fake.request })
  const failure = assert.rejects(exchange.result, /timed out/)
  await failure
  assert.equal(fake.aborted, 1)
})

test('开发者工具省略 redirect: manual，真机仍禁跳转并剥离 _wx_redirect', async () => {
  const devtools = fakeRequest()
  const onDevtools = exchangeWechat({
    url: `${URL_BASE}?limit=20&_wx_redirect=manual`,
    method: 'GET',
    header: { 'Cache-Control': 'no-store' },
    maxResponseBytes: 1024,
  }, { request: devtools.request, readPlatform: () => 'devtools' })
  const devtoolsCall = devtools.calls[0]!
  assert.equal(devtoolsCall.redirectOptionPresent, false)
  assert.equal(devtoolsCall.url, `${URL_BASE}?limit=20`)
  onDevtools.cancel()
  await assert.rejects(onDevtools.result)

  for (const platform of ['ios', 'android', 'windows', 'mac']) {
    const device = fakeRequest()
    const onDevice = exchangeWechat({
      url: `${URL_BASE}?limit=20&_wx_redirect=manual`,
      method: 'GET',
      header: { 'Cache-Control': 'no-store' },
      maxResponseBytes: 1024,
    }, { request: device.request, readPlatform: () => platform })
    const deviceCall = device.calls[0]!
    assert.equal(deviceCall.redirect, 'manual')
    assert.equal(deviceCall.redirectOptionPresent, true)
    assert.equal(deviceCall.url, `${URL_BASE}?limit=20`)
    onDevice.cancel()
    await assert.rejects(onDevice.result)
  }
})

test('宿主平台探测只在开发者工具下省略 redirect', () => {
  const scope = globalThis as { wx?: unknown }
  const wx = scope.wx
  try {
    scope.wx = { getDeviceInfo: () => ({ platform: 'devtools' }) }
    assert.equal(readHostPlatform(), 'devtools')
    assert.deepEqual(redirectOptionForHost(readHostPlatform()), {})

    scope.wx = { getDeviceInfo: () => ({ platform: 'ios' }) }
    assert.equal(readHostPlatform(), 'ios')
    assert.deepEqual(redirectOptionForHost(readHostPlatform()), { redirect: 'manual' })

    // 宿主缺少 getDeviceInfo 时按真机处理：宁可禁跳转，也不放开目标。
    scope.wx = {}
    assert.equal(readHostPlatform(), undefined)
    assert.deepEqual(redirectOptionForHost(readHostPlatform()), { redirect: 'manual' })

    // 非小程序宿主（离线测试、Web 预览）没有 wx。
    delete scope.wx
    assert.equal(readHostPlatform(), undefined)
  }
  finally {
    if (wx === undefined) {
      delete scope.wx
    }
    else {
      scope.wx = wx
    }
  }
})

test('严格 UTF-8 解码拒绝坏序列，严格 JSON 拒绝重复键', () => {
  const text = '{"名字":"宽带"}'
  assert.equal(decodeUtf8(encodeUtf8(text)), text)
  assert.throws(() => decodeUtf8(Uint8Array.from([0xC3])), /truncated/)
  assert.throws(() => decodeUtf8(Uint8Array.from([0x80])), /lead byte/)
  assert.throws(() => decodeUtf8(Uint8Array.from([0xED, 0xA0, 0x80])), /non-canonical/)
  assert.deepEqual(parseJsonStrict('{"a":1}'), { a: 1 })
  assert.throws(() => parseJsonStrict('{"a":1,"a":2}'), /duplicate/)
  assert.throws(() => parseJsonStrict('{"a":1,"\\u0061":2}'), /duplicate/)
  assert.deepEqual(parseJsonStrict('{"a":{"b":1},"c":2}'), { a: { b: 1 }, c: 2 })
})
