import type { WechatRequest, WechatResponseHeaders } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { SPEED_TEST_METHODS } from '../../src/platform/speed-test/index.ts'

export const ORIGIN = 'https://speed.fixture.example:8080'
export const CONTEXT = { roundId: 'local-round-id', seq: 71, timeoutMs: 1_200 }
export const KIB = 1024
export const PUBLIC_IP_ORIGIN = 'https://self-check.example.com'

export function publicIpLookupConfig() {
  return {
    enabled: true,
    version: 1,
    provider: '公网自查替身',
    approval: 'fixture-approval',
    disclosure: 'fixture-disclosure',
    domainRegistration: 'fixture-request-domain',
    verification: { ios: 'fixture-ios', android: 'fixture-android' },
    requestOrigins: [PUBLIC_IP_ORIGIN],
    path: '/self-check/my-ip',
  }
}

export function transportManifest() {
  const profile = (method: (typeof SPEED_TEST_METHODS)['wifi']) => ({
    methodId: method.methodId,
    downloadStepBytes: method.downloadStepBytes,
    uploadStepBytes: method.uploadStepBytes,
    maxDownloadResponseBytes: method.maxDownloadBytes,
    maxUploadRequestBytes: method.maxUploadBytes,
    verification: { ios: 'fixture-ios', android: 'fixture-android' },
  })

  return {
    version: 1,
    requestOrigins: [ORIGIN],
    nodes: [{
      enabled: true,
      protocol: 'speedtest-cn-variable-v1',
      origin: ORIGIN,
      nodeId: 'fixture-kunshan-shape',
      label: '昆山教育网测试替身',
      city: '昆山',
      province: '32',
      carrier: 'cernet',
      providerNodeId: 'fixture-412835',
      operator: '测试运营方',
      approval: 'fixture-approval',
      endpoints: {
        ping: { path: '/hello', cacheBusterParam: '_', status: 200, maxResponseBytes: 64, body: 'hello\n' },
        download: { path: '/download', cacheBusterParam: '_', status: 200, mediaType: 'application/octet-stream' },
        upload: { path: '/upload', status: 201, maxResponseBytes: 32, receipt: 'size=<N>', lineEnding: 'lf' },
      },
      profiles: {
        wifi: profile(SPEED_TEST_METHODS.wifi),
        conservative: profile(SPEED_TEST_METHODS.conservative),
      },
    }],
  }
}

type Options = Parameters<WechatRequest>[0]
type HeaderListener = (response: WechatResponseHeaders) => void

function mockCall(options: Options) {
  let listener: HeaderListener | undefined
  let aborts = 0
  return {
    options,
    get aborts() { return aborts },
    get hasHeaderListener() { return !!listener },
    task: {
      abort() {
        aborts++
        options.fail({ errMsg: 'request:fail abort' })
        options.complete()
      },
      onHeadersReceived(callback: HeaderListener) {
        assert.equal(listener, undefined)
        listener = callback
      },
      offHeadersReceived(callback: HeaderListener) {
        assert.equal(listener, callback)
        listener = undefined
      },
    },
    headers(header: WechatResponseHeaders['header'], statusCode?: number) {
      listener?.({ header, statusCode })
    },
    success(data: unknown, header: WechatResponseHeaders['header'], statusCode = 200) {
      options.success({ data, header, statusCode })
      options.complete()
    },
  }
}

export function harness() {
  let time = 0
  const timers = new Map<() => void, number>()
  const calls: ReturnType<typeof mockCall>[] = []
  const request: WechatRequest = (options) => {
    const call = mockCall(options)
    calls.push(call)
    return call.task
  }
  return {
    deps: {
      request,
      random: () => 0.25,
      clock: {
        now: () => time,
        schedule(delayMs: number, callback: () => void) {
          timers.set(callback, time + delayMs)
          return () => {
            timers.delete(callback)
          }
        },
      },
    },
    calls,
    pendingTimers: () => timers.size,
    advance(delayMs: number, runTimers = true) {
      time += delayMs
      if (runTimers) {
        for (const [callback, at] of timers) {
          if (time >= at) {
            callback()
          }
        }
      }
    },
  }
}

export function textBytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer
}

export function responseHeaders(bytes: number, type = 'text/plain; charset=utf-8') {
  return { 'Content-Length': String(bytes), 'Content-Type': type }
}
