/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import type { NetworkDetails } from '../../src/features/network-info/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { harness, PUBLIC_IP_ORIGIN, publicIpLookupConfig, responseHeaders, textBytes, transportManifest } from '../speed-test-http/fixture.ts'

const HUB_ORIGIN = 'https://hub.example.invalid'
const HUB_APP = 'ps-a'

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
      request(options: Parameters<typeof host.deps.request>[0]) {
        assert.ok(config.publicIp && options.url.startsWith(PUBLIC_IP_ORIGIN), '只有独立详情入口可调用请求')
        return host.deps.request(options)
      },
      connectSocket: () => assert.fail('未准入的测速不能打开 socket'),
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

test('固定微信装配：公开配置和旧变量齐全也不调用任何未准入的宿主端口', async (t) => {
  const host = await releaseRuntime(t, { origin: HUB_ORIGIN, app: HUB_APP })
  assert.equal(host.home.getSnapshot().state.status, 'idle')
  assert.equal(host.calls.length, 0)
  const first = host.home.start()
  assert.equal(host.home.start(), first)
  assert.deepEqual(await first, { status: 'stopped', roundId: 'hub-local-1', reason: 'unconfigured', completed: {} })
  host.connect('none')
  assert.deepEqual(await host.home.start(), { status: 'stopped', roundId: 'hub-local-2', reason: 'offline', completed: {} })
  assert.equal(host.listeners, 0)
  assert.equal(host.calls.length, 0)
  assert.equal(host.writes, 0)
  assert.deepEqual(host.stored, { fixture: 'existing' })
})

test('详情独立手动查询；起测取消在途请求，结束后恢复查询和复制', async (t) => {
  const host = await releaseRuntime(t, { origin: HUB_ORIGIN, app: HUB_APP, publicIp: true })
  host.connect('4g')
  let details: NetworkDetails | undefined
  t.after(host.network.subscribeDetails(snapshot => details = snapshot))
  await setImmediate()
  assert.equal(details?.publicIp.status, 'ready')
  assert.equal(host.calls.length, 0)
  const waiting = host.network.refreshPublicIp()
  assert.equal(host.calls[0].options.url, PUBLIC_IP_ORIGIN + publicIpLookupConfig().path)
  const round = host.home.start()
  assert.equal(details?.publicIp.status, 'paused')
  await host.network.refreshPublicIp()
  assert.equal(host.calls[0].aborts, 1)
  await waiting
  await round
  assert.equal(host.calls.length, 1)
  assert.equal(details?.publicIp.status, 'ready')
  const lookup = host.network.refreshPublicIp()
  const address = '2606:4700:0020:0000:0000:0000:0000:0071'
  const bytes = textBytes(JSON.stringify({ ip: address }))
  const headers = responseHeaders(bytes.byteLength, 'application/json')
  host.calls[1].headers(headers, 200)
  host.calls[1].success(bytes, headers, 200)
  await lookup
  assert.equal(await host.network.copyAddress('publicIp'), 'copied')
  assert.deepEqual(host.copied, [address])
  assert.equal(host.writes, 0)
})
