/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWechatCandidatePort } from '../../src/platform/wechat/candidates.ts'

const URL_BASE = 'https://hub.example.invalid/api/v1/apps/ps-a/precision-speed/speed-tests/candidates'
const MAX = 4096

interface Call {
  url: string
  redirect: 'manual' | undefined
  redirectOptionPresent: boolean
  enableCache: boolean
  enableProfile: boolean
  header: Record<string, string>
  success: (response: { statusCode: number, data: unknown, header: Record<string, unknown> }) => void
  fail: (error: { errMsg: string }) => void
}

function fakeRequest() {
  const calls: Call[] = []
  let aborted = 0
  const request: WechatRequest = (options) => {
    calls.push({
      url: options.url,
      redirect: options.redirect,
      redirectOptionPresent: 'redirect' in options,
      enableCache: options.enableCache,
      enableProfile: options.enableProfile,
      header: options.header,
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

const clock = { now: () => 0 }

test('候选请求使用精确目标、禁跳转、无凭据并限体', async () => {
  const fake = fakeRequest()
  const port = createWechatCandidatePort({ clock, request: fake.request })
  const task = port.get({ url: URL_BASE, maxResponseBytes: MAX, deadlineMs: 1000 })

  const call = fake.calls[0]!
  assert.equal(call.url, URL_BASE)
  assert.equal(call.redirect, 'manual')
  assert.equal(call.enableCache, false)
  assert.equal(call.enableProfile, false)
  assert.deepEqual(call.header, {
    'accept': 'application/json',
    'accept-encoding': 'identity',
    'cache-control': 'no-cache, no-store, max-age=0',
  })
  assert.equal(Object.keys(call.header).some(name => /authorization|cookie/i.test(name)), false)

  call.success({ statusCode: 200, data: new ArrayBuffer(2), header: { 'x-request-id': 'r1' } })
  await task.result.then((response) => {
    assert.equal(response.status, 200)
    assert.equal(response.headers['x-request-id'], 'r1')
  })
})

test('开发者工具追加的 _wx_redirect 被移除而不是改写目标', async () => {
  const fake = fakeRequest()
  const port = createWechatCandidatePort({ clock, request: fake.request })
  const first = port.get({ url: `${URL_BASE}?use_ip_hint=false`, maxResponseBytes: MAX, deadlineMs: 1000 })

  assert.equal(fake.calls[0]!.url, `${URL_BASE}?use_ip_hint=false`)
  first.cancel()
  await assert.rejects(first.result)

  const fake2 = fakeRequest()
  const port2 = createWechatCandidatePort({ clock, request: fake2.request })
  const second = port2.get({ url: `${URL_BASE}?_wx_redirect=manual`, maxResponseBytes: MAX, deadlineMs: 1000 })
  assert.equal(fake2.calls[0]!.url, URL_BASE)
  second.cancel()
  await assert.rejects(second.result)
})

test('候选人端口在开发者工具下不发 redirect: manual，真机保留并剥离 _wx_redirect', async () => {
  const devtools = fakeRequest()
  const port = createWechatCandidatePort({ clock, request: devtools.request, readPlatform: () => 'devtools' })
  const onDevtools = port.get({ url: `${URL_BASE}?use_ip_hint=false&_wx_redirect=manual`, maxResponseBytes: MAX, deadlineMs: 1000 })
  const devtoolsCall = devtools.calls[0]!
  assert.equal(devtoolsCall.redirectOptionPresent, false)
  assert.equal(devtoolsCall.url, `${URL_BASE}?use_ip_hint=false`)
  onDevtools.cancel()
  await assert.rejects(onDevtools.result)

  const device = fakeRequest()
  const devicePort = createWechatCandidatePort({ clock, request: device.request, readPlatform: () => 'android' })
  const onDevice = devicePort.get({ url: `${URL_BASE}?_wx_redirect=manual`, maxResponseBytes: MAX, deadlineMs: 1000 })
  const deviceCall = device.calls[0]!
  assert.equal(deviceCall.redirect, 'manual')
  assert.equal(deviceCall.redirectOptionPresent, true)
  assert.equal(deviceCall.url, URL_BASE)
  onDevice.cancel()
  await assert.rejects(onDevice.result)
})

test('超出限体的响应被拒绝', async () => {
  const fake = fakeRequest()
  const port = createWechatCandidatePort({ clock, request: fake.request })
  const task = port.get({ url: URL_BASE, maxResponseBytes: 4, deadlineMs: 1000 })
  fake.calls[0]!.success({ statusCode: 200, data: new ArrayBuffer(5), header: {} })
  await assert.rejects(task.result)
})

test('cancel 主动中止并拒绝结果', async () => {
  const fake = fakeRequest()
  const port = createWechatCandidatePort({ clock, request: fake.request })
  const task = port.get({ url: URL_BASE, maxResponseBytes: MAX, deadlineMs: 1000 })
  task.cancel()
  await assert.rejects(task.result)
  assert.equal(fake.aborted, 1)
})
