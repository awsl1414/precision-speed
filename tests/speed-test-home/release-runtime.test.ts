/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import type { NetworkDetails } from '../../src/features/network-info/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { harness, KIB, PUBLIC_IP_ORIGIN, publicIpLookupConfig, responseHeaders, textBytes, transportManifest } from '../speed-test-http/fixture.ts'
import { FIRST_NODE, HUB_APP, HUB_ORIGIN, HUB_ROUTE, hubFixture, hubNode, jsonFixture, SECOND_NODE, THIRD_NODE } from '../speed-test-http/hub-fixture.ts'

const first = hubNode(FIRST_NODE, 'speedtest-cn:z', '教育网')
const second = hubNode(SECOND_NODE, 'speedtest-cn:a', '联通')
const third = hubNode(THIRD_NODE, 'speedtest-cn:b')
const route = (networkType: Connection, useIpHint = false) => `${HUB_ROUTE}?network_type=${networkType}${useIpHint ? '&use_ip_hint=true' : ''}`

type Connection = 'wifi' | '2g' | '3g' | '4g' | '5g' | 'unknown' | 'none'
interface NetworkStatus {
  networkType: Connection
  isConnected: boolean
}

async function releaseRuntime(t: TestContext, config: { origin?: string, app?: string, publicIp?: boolean } = {}) {
  const output = await build({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    define: {
      'import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN': JSON.stringify(config.origin ?? ''),
      'import.meta.env.VITE_PRECISION_SPEED_HUB_APP': JSON.stringify(config.app ?? ''),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_MANIFEST': JSON.stringify(JSON.stringify(transportManifest())),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_EGRESS': JSON.stringify('fixture-old-egress'),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_QUALIFICATION': JSON.stringify('fixture-old-trial'),
      'import.meta.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP': JSON.stringify(config.publicIp ? JSON.stringify(publicIpLookupConfig()) : ''),
    },
    build: { write: false, lib: { entry: fileURLToPath(new URL('./runtime-fixture.ts', import.meta.url)), formats: ['es'] } },
  })
  assert.ok(Array.isArray(output))
  const bundle = output[0].output[0]
  assert.equal(bundle.type, 'chunk')
  assert.ok(!bundle.code.includes('fixture-old-egress') && !bundle.code.includes(transportManifest().requestOrigins[0]))

  const host = harness()
  const listeners = new Set<(status: NetworkStatus) => void>()
  const copied: string[] = []
  const storage = new Map<string, unknown>([['precision-speed:speed-history:v1', { fixture: 'existing' }]])
  let connection: Connection = 'wifi'
  let writes = 0
  t.mock.method(Date, 'now', () => 1_732_800_000_000 + host.deps.clock.now())
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => host.deps.clock.schedule(delay, callback))
  t.mock.method(globalThis, 'clearTimeout', (cancel?: () => void) => cancel?.())
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      request: host.deps.request,
      getLocation: () => assert.fail('测速不得调用定位'),
      startWifi: () => assert.fail('测速订阅不得读取 Wi-Fi 身份'),
      getConnectedWifi: () => assert.fail('测速订阅不得读取 Wi-Fi 身份'),
      login: () => assert.fail('匿名选站和测速不得登录'),
      getAccountInfoSync: () => assert.fail('不读取应用身份判断资格'),
      getNetworkType({ success }: { success: (status: Pick<NetworkStatus, 'networkType'>) => void }) {
        success({ networkType: connection })
      },
      getLocalIPAddress({ success }: { success: (result: { localip: string }) => void }) {
        success({ localip: '192.0.2.1' })
      },
      onNetworkStatusChange(listener: (status: NetworkStatus) => void) { listeners.add(listener) },
      offNetworkStatusChange(listener: (status: NetworkStatus) => void) { listeners.delete(listener) },
      getStorageSync: (key: string) => storage.get(key) ?? '',
      setStorageSync(key: string, value: unknown) {
        storage.set(key, value)
        writes++
      },
      setClipboardData({ data, success }: { data: string, success: () => void }) {
        copied.push(data)
        success()
      },
    },
  })
  t.after(() => Reflect.deleteProperty(globalThis, 'wx'))
  const entry = `data:text/javascript;base64,${Buffer.from(bundle.code).toString('base64')}#${encodeURIComponent(t.name)}`
  const { speedTestHome: home, networkInformation: network }: typeof import('./runtime-fixture.ts') = await import(entry)
  t.after(home.cancel)
  return {
    ...host,
    home,
    network,
    copied,
    get writes() { return writes },
    get stored() { return storage.get('precision-speed:speed-history:v1') },
    get listeners() { return listeners.size },
    connect(next: Connection) {
      connection = next
      for (const listener of [...listeners]) {
        listener({ networkType: next, isConnected: next !== 'none' })
      }
    },
  }
}

type Host = Awaited<ReturnType<typeof releaseRuntime>>
const configured = { origin: HUB_ORIGIN, app: HUB_APP }

async function respond(host: Host, index: number, data: ArrayBuffer, elapsed = 100, mediaType?: string, status = 200) {
  host.advance(elapsed)
  const header = responseHeaders(data.byteLength, mediaType)
  host.calls[index].headers(header, status)
  host.calls[index].success(data, header, status)
  await setImmediate()
}

async function json(host: Host, index: number, value: unknown, status = 200, additionalHeaders?: Record<string, string>) {
  const { data, headers } = jsonFixture(value, additionalHeaders)
  host.calls[index].headers(headers, status)
  host.calls[index].success(data, headers, status)
  await setImmediate()
}

function hello(host: Host, index: number, elapsed = 100) {
  return respond(host, index, textBytes('hello\n'), elapsed)
}

test('缺配置、未点开始、离线均零请求，不启用旧环境清单或出口自查', async (t) => {
  const missing = await releaseRuntime(t, { origin: HUB_ORIGIN })
  assert.equal((await missing.home.start()).status, 'stopped')
  assert.deepEqual(missing.calls, [])
  const offline = await releaseRuntime(t, configured)
  assert.deepEqual(offline.calls, [])
  offline.connect('none')
  assert.deepEqual(await offline.home.start(), { status: 'stopped', roundId: 'hub-local-1', reason: 'offline', completed: {} })
  assert.deepEqual(offline.calls, [])
})

test('用户每轮选择、三候选共享窗口、最快同节点实测、精确字节且不保存旧成绩', async (t) => {
  const host = await releaseRuntime(t, configured)
  const outcome = host.home.start()
  assert.equal(host.home.start({ useIpHint: true }), outcome)
  await setImmediate()
  assert.deepEqual(host.calls.map(call => call.options.url), [route('wifi')])
  const { options } = host.calls[0]
  assert.equal(options.method, 'GET')
  assert.equal(options.timeout, 2_000)
  assert.equal(options.data, undefined)
  assert.deepEqual(Object.keys(options.header).sort(), ['accept', 'accept-encoding', 'cache-control', 'pragma'])
  assert.equal(options.redirect, 'manual')
  assert.equal(options.enableCache, false)
  await json(host, 0, hubFixture(first, second, third))
  assert.deepEqual(host.calls.slice(1).map(call => [call.options.url, call.options.timeout]), [FIRST_NODE, SECOND_NODE, THIRD_NODE].map(url => [`${url}/hello`, 1200]))
  await hello(host, 2, 50)
  await hello(host, 1, 20)
  host.advance(1130)
  await setImmediate()
  assert.equal(host.calls[3].aborts, 1)
  for (const [index, ms] of [[4, 62], [5, 0], [6, 25]]) {
    assert.equal(host.calls[index].options.url, `${SECOND_NODE}/hello`)
    await hello(host, index, ms)
  }
  for (const [index, bytes] of [[7, 64 * KIB], [8, 768 * KIB]]) {
    assert.equal(host.calls[index].options.url, `${SECOND_NODE}/download?size=${bytes}`)
    await respond(host, index, new ArrayBuffer(bytes), 100, 'application/octet-stream')
  }
  for (const [index, bytes] of [[9, 32 * KIB], [10, 384 * KIB]]) {
    const { options } = host.calls[index]
    assert.equal(options.url, `${SECOND_NODE}/upload`)
    assert.equal(options.method, 'POST')
    assert.equal(options.header['content-type'], 'application/octet-stream')
    assert.equal(options.data?.byteLength, bytes)
    assert.deepEqual([...new Uint8Array(options.data!).slice(0, 3)], [0, 128, 255])
    await respond(host, index, textBytes(`size=${bytes}\n`), 100, 'text/plain', 201)
  }
  const result = await outcome
  assert.equal(result.status, 'succeeded')
  if (result.status === 'succeeded') {
    assert.equal(result.probeMs, 50)
    assert.equal(result.result.latencyMs, 25)
    assert.ok(Math.abs(result.result.downloadMbps - 34.07872) < 1e-10)
    assert.ok(Math.abs(result.result.uploadMbps - 17.03936) < 1e-10)
    assert.equal(result.result.nodeId, second.id)
  }
  assert.deepEqual(host.stored, { fixture: 'existing' })
  assert.equal(host.writes, 0)
  assert.equal(host.listeners, 0)
  assert.equal(host.calls.length, 11)
  const retest = host.home.start({ useIpHint: true })
  await setImmediate()
  assert.equal(host.calls[11].options.url, route('wifi', true))
  host.home.cancel()
  await retest
})

test('弱网前两条共享 2 秒，同耗时按 Hub 顺序；方向 6 秒上限、预算所限和单项失败', async (t) => {
  const host = await releaseRuntime(t, configured)
  host.connect('3g')
  const outcome = host.home.start()
  await setImmediate()
  await json(host, 0, hubFixture(first, second, third))
  assert.deepEqual(host.calls.slice(1).map(call => [call.options.url, call.options.timeout]), [FIRST_NODE, SECOND_NODE].map(url => [`${url}/hello`, 2000]))
  await hello(host, 2, 20)
  await hello(host, 1, 0)
  for (let index = 3; index <= 5; index++) {
    assert.equal(host.calls[index].options.url, `${FIRST_NODE}/hello`)
    await hello(host, index)
  }
  await respond(host, 6, new ArrayBuffer(64 * KIB), 1, 'application/octet-stream')
  assert.equal(host.calls[7].options.url, `${FIRST_NODE}/download?size=${2 * 1024 * KIB}`)
  await respond(host, 7, new ArrayBuffer(2 * 1024 * KIB), 10, 'application/octet-stream')
  await respond(host, 8, textBytes(`size=${32 * KIB}\n`), 2900, 'text/plain', 201)
  assert.equal(host.calls[9].options.timeout, 3100)
  host.advance(3100)
  assert.equal(host.calls[9].aborts, 1)
  const stopped = await outcome
  assert.equal(stopped.status, 'stopped')
  if (stopped.status === 'stopped') {
    assert.equal(stopped.failedPhase, 'upload')
    assert.equal(stopped.reason, 'timeout')
    assert.deepEqual(stopped.budgetLimited, { download: true })
    assert.ok(stopped.completed.downloadMbps! > 0)
    assert.equal(stopped.completed.uploadMbps, undefined)
  }
  assert.equal(host.writes, 0)
})

test('取消、宿主同类型变更、离线或后台封存轮次与所有在途请求，迟到回执不会推进', async (t) => {
  const host = await releaseRuntime(t, configured)
  for (const [i, end] of [() => host.home.cancel(), () => host.connect('wifi'), () => host.connect('none'), () => host.home.onAppHide()].entries()) {
    host.connect('wifi')
    const outcome = host.home.start()
    await setImmediate()
    const requestIndex = host.calls.length - 1
    if (i > 0) {
      await json(host, requestIndex, hubFixture(first, second))
    }
    end()
    const stop = await outcome
    assert.equal(stop.status, 'stopped')
    assert.ok(host.calls.slice(requestIndex + Number(i > 0)).every(call => call.aborts === 1 && !call.hasHeaderListener))
    const count = host.calls.length
    if (i === 0) {
      await json(host, requestIndex, hubFixture(first, second))
    }
    else {
      await hello(host, count - 1)
    }
    assert.equal(host.calls.length, count)
    assert.equal(host.listeners, 0)
    assert.equal(host.writes, 0)
  }
})

test('全探测落选不进正式阶段，重试后探测成功也不能代替字节回执', async (t) => {
  const host = await releaseRuntime(t, configured)
  const neverProbed = host.home.start()
  await setImmediate()
  await json(host, 0, hubFixture(first, second))
  host.calls[1].headers({ Location: 'https://redirect.example.invalid' }, 302)
  await respond(host, 2, textBytes('blocked\n'))
  const noNode = await neverProbed
  assert.equal(noNode.status === 'stopped' && noNode.reason, 'no-node')
  assert.equal(host.calls.length, 3)

  const retry = host.home.start()
  await setImmediate()
  assert.equal(host.calls[3].options.url, route('wifi'))
  await json(host, 3, hubFixture(first))
  for (let index = 4; index <= 7; index++) {
    await hello(host, index)
  }
  await respond(host, 8, new ArrayBuffer(64 * KIB), 100, 'application/octet-stream')
  await respond(host, 9, new ArrayBuffer(768 * KIB), 100, 'application/octet-stream')
  await respond(host, 10, textBytes('size=32769\n'), 100, 'text/plain', 201)
  const done = await retry
  assert.equal(done.status, 'stopped')
  if (done.status === 'stopped') {
    assert.equal(done.reason, 'protocol')
    assert.equal(done.failedPhase, 'upload')
    assert.equal(done.completed.latencyMs, 100)
    assert.ok(done.completed.downloadMbps! > 0)
    assert.equal(done.completed.uploadMbps, undefined)
  }
  assert.equal(host.calls.length, 11)
  assert.equal(host.writes, 0)
})

test('详情自查仍独立点按、测速期间暂停、恢复后正常查询和复制', async (t) => {
  const host = await releaseRuntime(t, { ...configured, publicIp: true })
  host.connect('4g')
  let details: NetworkDetails | undefined
  t.after(host.network.subscribeDetails(snapshot => details = snapshot))
  await setImmediate()
  assert.equal(details?.publicIp.status, 'ready')
  assert.equal(host.calls.length, 0)
  const waiting = host.network.refreshPublicIp()
  const url = `${PUBLIC_IP_ORIGIN}${publicIpLookupConfig().path}`
  assert.equal(host.calls[0].options.url, url)
  const round = host.home.start()
  await waiting
  await setImmediate()
  assert.equal(host.calls[0].aborts, 1)
  assert.equal(details?.publicIp.status, 'paused')
  assert.equal(host.calls[1].options.url, route('4g'))
  await host.network.refreshPublicIp()
  assert.equal(host.calls.length, 2)
  host.home.cancel()
  await round
  assert.equal(details?.publicIp.status, 'ready')
  const secondLookup = host.network.refreshPublicIp()
  const address = '2606:4700:0020:0000:0000:0000:0000:0071'
  await json(host, 2, { ip: address })
  await secondLookup
  assert.equal(await host.network.copyAddress('publicIp'), 'copied')
  assert.deepEqual(host.copied, [address])
  assert.equal(host.writes, 0)
})
