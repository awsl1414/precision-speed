/* eslint-disable test/no-import-node-test -- 沿用项目 Node 测试运行器。 */
import type { NetworkDetails } from '../../src/features/network-info/index.ts'
import type { PublicEgressResponse, TrustedPublicEgressPort } from '../../src/platform/speed-test/public-egress.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createNetworkInformation } from '../../src/features/network-info/index.ts'
import { composeV1SpeedTest } from '../../src/platform/speed-test/home-v1.ts'
import { createPublicEgressSource } from '../../src/platform/speed-test/public-egress.ts'
import { harness, textBytes } from '../speed-test-http/fixture.ts'

const origin = 'https://hub.example.invalid'
const appKey = 'ps-a'
const url = `${origin}/api/v1/apps/ps-a/precision-speed/network-info/public-egress`
const ipAddress = '2606:4700:0020:0000:0000:0000:0000:0071'
const json = JSON.stringify({ ipAddress })

function fixture() {
  const host = harness()
  const calls: { input: Parameters<TrustedPublicEgressPort['get']>[0], resolve: (value: PublicEgressResponse) => void, cancels: number }[] = []
  const trusted: TrustedPublicEgressPort = {
    get(input) {
      const { promise: result, resolve } = Promise.withResolvers<PublicEgressResponse>()
      const call = { input, resolve, cancels: 0 }
      calls.push(call)
      return {
        result,
        cancel() {
          call.cancels++
        },
      }
    },
  }
  const config = { origin: `${origin}/`, appKey, clock: host.deps.clock, trusted }
  return { ...host, config, egressCalls: calls, source: createPublicEgressSource(config)! }
}

function response(data = json, options: Partial<PublicEgressResponse> = {}): PublicEgressResponse {
  return { status: 200, responseUrl: url, headers: { 'Content-Type': 'application/json' }, body: textBytes(data), ...options }
}

test('公网自查只接受公共 Hub 配置及明确授信的匿名端口', () => {
  const { config, egressCalls } = fixture()
  for (const invalid of [
    { ...config, trusted: undefined },
    { ...config, origin: 'https://user@hub.example.invalid' },
    { ...config, origin: 'https://hub.example.invalid/base' },
    { ...config, origin: 'http://hub.example.invalid' },
    { ...config, appKey: 'ps-a?ip=8.8.4.4' },
    { ...config, appKey: 'ps-a\n' },
    { ...config, appKey: '' },
  ]) {
    assert.equal(createPublicEgressSource(invalid), undefined)
  }
  assert.equal(egressCalls.length, 0)
})

test('匿名 GET 请求只有精确 URL 和预算，单在途并接受公网 IPv4 与完整 IPv6', async () => {
  const { source, egressCalls, pendingTimers } = fixture()
  const first = source.read()
  assert.equal(await source.read().promise, null)
  assert.deepEqual(egressCalls.map(call => call.input), [{ url, maxResponseBytes: 4096, deadlineMs: 1200 }])
  egressCalls[0].resolve(response())
  assert.equal(await first.promise, ipAddress)
  const second = source.read()
  egressCalls[1].resolve(response('{"ipAddre\\u0073s":"8.8.4.4"}'))
  assert.equal(await second.promise, '8.8.4.4')
  assert.equal(pendingTimers(), 0)
})

test('503、429 和非合同回执不可用，不自动重发', async () => {
  const { source, egressCalls, advance, pendingTimers } = fixture()
  const invalid = [
    response('{"code":"service_unavailable","message":"Not available","details":null}', { status: 503 }),
    response('{"code":"too_many_requests","message":"Try later","details":null}', { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }),
    response(json, { status: 302 }),
    response(json, { responseUrl: url.replace('hub.example.invalid', 'hub.example.invalid:443') }),
    response(json, { responseUrl: `${url}?next=1` }),
    response(json, { responseUrl: undefined }),
    response(json, { headers: { 'Content-Type': 'text/plain' } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'content-type': 'application/json' } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'Location': url } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'Age': '1' } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'Content-Length': '4097' } }),
    response(json, { headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } }),
    response(json, { body: Uint8Array.of(0x7B, 0xFF, 0x7D).buffer }),
    response(''),
    response('{'),
    response(`{"ip":"${ipAddress}"}`),
    response(`{"IpAddress":"${ipAddress}"}`),
    response(`{"ipAddress":"${ipAddress}","extra":null}`),
    response(`{"ipAddress":"127.0.0.1","ipAddress":"${ipAddress}"}`),
    ...['100.64.0.1', '192.0.2.1', '2001:db8::1', '::ffff:8.8.4.4', 'fe80::1', '8.8.4.4 '].map(ip => response(JSON.stringify({ ipAddress: ip }))),
  ]
  for (const [index, value] of invalid.entries()) {
    const lookup = source.read()
    egressCalls[index].resolve(value)
    assert.equal(await lookup.promise, null, `case ${index}`)
    advance(5_000)
    assert.equal(egressCalls.length, index + 1)
    assert.equal(pendingTimers(), 0)
  }
})

test('接收边界含 4 KiB，不含截止时刻；超时和显式取消仅释放一次', async () => {
  const { source, egressCalls, advance, pendingTimers } = fixture()
  const exact = source.read()
  egressCalls[0].resolve(response(json.padEnd(4096, ' ')))
  assert.equal(await exact.promise, ipAddress)
  const oversized = source.read()
  egressCalls[1].resolve(response(json.padEnd(4097, ' ')))
  assert.equal(await oversized.promise, null)
  const expired = source.read()
  advance(1199)
  assert.equal(egressCalls[2].cancels, 0)
  advance(1)
  assert.equal(egressCalls[2].cancels, 1)
  egressCalls[2].resolve(response())
  assert.equal(await expired.promise, null)
  const late = source.read()
  advance(1200, false)
  egressCalls[3].resolve(response())
  assert.equal(await late.promise, null)
  assert.equal(egressCalls[3].cancels, 1)
  const cancelled = source.read()
  cancelled.abort()
  cancelled.abort()
  egressCalls[4].resolve(response())
  assert.equal(await cancelled.promise, null)
  assert.equal(egressCalls[4].cancels, 1)
  assert.equal(egressCalls.length, 5)
  assert.equal(pendingTimers(), 0)
})

test('详情自动请求，起测、切网和离页封存地址，只有当前值可复制', async () => {
  const { config, source, egressCalls } = fixture()
  let onChange: ((type: 'wifi' | 'offline') => void) | undefined
  const copied: string[] = []
  const connection = {
    readConnection: async () => 'wifi' as const,
    subscribeConnection(listener: NonNullable<typeof onChange>) {
      onChange = listener
      return () => {
        onChange = undefined
      }
    },
  }
  const network = createNetworkInformation({
    ...connection,
    readLocalIp: async () => '192.168.1.4',
    readSignal: async () => ({ value: 70, unit: '%' }),
    copyText: async (text) => { copied.push(text) },
  })
  const { home } = composeV1SpeedTest({
    origin,
    appKey,
    idleClock: { ...config.clock, calendarNow: config.clock.now },
    connection: { ...connection, subscribeConnection: () => () => {} },
    readIpHintConsent: () => assert.fail('自查不读取归属授权'),
  })
  network.configurePublicIpReader(source)
  const unsubscribe = home.subscribe(({ state }) => network.setSpeedTestActive(state.status === 'running'))
  let details: NetworkDetails | undefined
  const listen = () => network.subscribeDetails((snapshot) => {
    details = snapshot
  })
  const close = listen()
  await setImmediate()
  assert.equal(egressCalls.length, 1, '进入详情后无需点按即自动查询')
  assert.equal(details?.publicIp.status, 'loading')

  const round = home.start()
  assert.equal(details?.publicIp.status, 'paused')
  assert.equal(egressCalls[0].cancels, 1)
  egressCalls[0].resolve(response())
  await setImmediate()
  assert.equal(await network.copyAddress('publicIp'), 'unavailable', '测速期间地址不可复制')

  await round
  assert.equal(details?.publicIp.status, 'loading', '测速结束后自动恢复查询，无需人工入口')
  assert.equal(egressCalls.length, 2)
  egressCalls[1].resolve(response())
  await setImmediate()
  assert.deepEqual(details?.publicIp, { status: 'available', value: ipAddress })

  onChange?.('offline')
  assert.equal(details?.publicIp.status, 'offline')
  assert.equal(await network.copyAddress('publicIp'), 'unavailable')
  onChange?.('wifi')
  assert.equal(details?.publicIp.status, 'loading', '重新联网后自动重新查询')
  assert.equal(egressCalls.length, 3)
  egressCalls[2].resolve(response())
  await setImmediate()
  assert.deepEqual(details?.publicIp, { status: 'available', value: ipAddress })
  assert.deepEqual(details?.summary.publicIp, { status: 'unavailable' }, '首页摘要不借用详情自查结果')
  assert.equal(await network.copyAddress('publicIp'), 'copied')
  assert.deepEqual(copied, [ipAddress])

  network.refresh()
  await setImmediate()
  assert.equal(egressCalls.length, 4, '刷新设备字段同时重新查询该字段')
  close()
  assert.equal(egressCalls[3].cancels, 1)
  egressCalls[3].resolve(response())
  await setImmediate()
  assert.equal(await network.copyAddress('publicIp'), 'unavailable')

  const closeAgain = listen()
  await setImmediate()
  assert.equal(egressCalls.length, 5, '重新进入详情重新查询')
  egressCalls[4].resolve(response())
  await setImmediate()
  assert.deepEqual(details?.publicIp, { status: 'available', value: ipAddress })
  closeAgain()
  unsubscribe()
})
