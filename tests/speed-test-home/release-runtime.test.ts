/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import type { speedTestHome } from '../../src/platform/wechat/speed-test-runtime.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { harness, ORIGIN, responseHeaders, textBytes, transportManifest } from '../speed-test-http/fixture.ts'

const EGRESS_ORIGIN = 'https://uapis.cn'
const EGRESS_URL = `${EGRESS_ORIGIN}/api/v1/network/myip`
const EGRESS_CONFIG = JSON.stringify({
  enabled: true,
  approval: 'fixture-approval',
  disclosure: 'fixture-disclosure',
  requestOrigins: [EGRESS_ORIGIN],
})
const MANIFEST = JSON.stringify(transportManifest())

interface NetworkStatus {
  networkType: 'wifi' | '4g' | 'none'
  isConnected: boolean
}
type NetworkListener = (status: NetworkStatus) => void

async function releaseRuntime(t: TestContext, manifest?: string, egress?: string) {
  const output = await build({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    define: {
      'import.meta.env.VITE_PRECISION_SPEED_TEST_MANIFEST': JSON.stringify(manifest),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_EGRESS': JSON.stringify(egress),
    },
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('../../src/platform/wechat/speed-test-runtime.ts', import.meta.url)),
        formats: ['es'],
      },
    },
  })
  assert.ok(Array.isArray(output))
  const bundle = output[0].output[0]
  assert.equal(bundle.type, 'chunk')

  const host = harness()
  const listeners = new Set<NetworkListener>()
  const storage = new Map<string, unknown>()
  let connection: NetworkStatus['networkType'] = 'wifi'
  let writes = 0
  t.mock.method(Date, 'now', () => 1_732_800_000_000 + host.deps.clock.now())
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      request: host.deps.request,
      getNetworkType({ success }: { success: (status: Pick<NetworkStatus, 'networkType'>) => void }) {
        success({ networkType: connection })
      },
      onNetworkStatusChange: (listener: NetworkListener) => listeners.add(listener),
      offNetworkStatusChange: (listener: NetworkListener) => listeners.delete(listener),
      getStorageSync: (key: string) => storage.get(key) ?? '',
      setStorageSync(key: string, value: unknown) {
        storage.set(key, value)
        writes++
      },
    },
  })
  t.after(() => Reflect.deleteProperty(globalThis, 'wx'))
  const entry = `data:text/javascript;base64,${Buffer.from(bundle.code).toString('base64')}#${encodeURIComponent(t.name)}`
  const { speedTestHome: home }: { speedTestHome: typeof speedTestHome } = await import(entry)
  t.after(home.cancel)

  return {
    ...host,
    home,
    connect(networkType: NetworkStatus['networkType']) {
      connection = networkType
      for (const listener of listeners) {
        listener({ networkType, isConnected: networkType !== 'none' })
      }
    },
    get saved() { return storage.get('precision-speed:speed-history:v1') },
    get writes() { return writes },
  }
}

type Host = Awaited<ReturnType<typeof releaseRuntime>>

async function respond(host: Host, index: number, data: ArrayBuffer, mediaType?: string, status = 200) {
  host.advance(100)
  const header = responseHeaders(data.byteLength, mediaType)
  host.calls[index].headers(header, status)
  host.calls[index].success(data, header, status)
  await setImmediate()
}

test('默认和错误清单先于出口自查短路，且不保存失败结果', async (t) => {
  const manifest = transportManifest()
  const [node] = manifest.nodes
  for (const [name, manifestInput, egressInput] of [
    ['无发布输入', undefined, undefined],
    ['空清单与空出口', JSON.stringify({ version: 1, requestOrigins: [], nodes: [] }), ''],
    ['JSON 损坏但出口已配置', '{', EGRESS_CONFIG],
    ['未知清单版本', JSON.stringify({ ...manifest, version: 2 }), EGRESS_CONFIG],
    ['缺少授权证据', JSON.stringify({ ...manifest, nodes: [{ ...node, approval: '' }] }), EGRESS_CONFIG],
  ] as const) {
    await t.test(name, async (t) => {
      const host = await releaseRuntime(t, manifestInput, egressInput)
      assert.deepEqual(host.calls, [])
      const outcome = await host.home.start()
      assert.equal(outcome.status, 'stopped')
      assert.equal(outcome.reason, 'no-node')
      assert.deepEqual(host.calls, [])
      assert.equal(host.saved, undefined)
    })
  }

  await t.test('当前蜂窝网络没有已验收档位', async (t) => {
    const wifiOnly = { ...node, profiles: { wifi: node.profiles.wifi } }
    const host = await releaseRuntime(t, JSON.stringify({ ...manifest, nodes: [wifiOnly] }), EGRESS_CONFIG)
    host.connect('4g')
    const outcome = await host.home.start()
    assert.equal(outcome.status, 'stopped')
    assert.equal(outcome.reason, 'no-node')
    assert.deepEqual(host.calls, [])
    assert.equal(host.saved, undefined)
  })
})

test('游客主动开始才查询出口，按归属选点并将当轮三项成绩存入本机', async (t) => {
  const manifest = transportManifest()
  const preferred = manifest.nodes[0]
  const fallbackOrigin = 'https://fallback.fixture.example'
  manifest.requestOrigins.push(fallbackOrigin)
  manifest.nodes.unshift({ ...preferred, origin: fallbackOrigin, nodeId: 'fixture-fallback', province: '44', carrier: 'telecom' })
  const host = await releaseRuntime(t, JSON.stringify(manifest), EGRESS_CONFIG)
  assert.deepEqual(host.calls, [])
  assert.equal(host.home.getSnapshot().state.status, 'idle')

  const attempt = host.home.start()
  assert.equal(host.home.start(), attempt)
  await setImmediate()
  assert.deepEqual(host.calls.map(call => call.options.url), [EGRESS_URL])
  const ip = '117.182.103.101'
  await respond(host, 0, textBytes(JSON.stringify({ ip, region: 'China Jiangsu Suzhou', asn: 'AS4538' })), 'application/json')
  const probeOrigins = host.calls.slice(1).map(call => new URL(call.options.url).origin)
  assert.deepEqual(probeOrigins, [ORIGIN, fallbackOrigin])
  await respond(host, 2, textBytes('hello\n'))
  await respond(host, 1, textBytes('hello\n'))

  for (let i = 3; i < 6; i++) {
    await respond(host, i, textBytes('hello\n'))
  }
  for (const [index, expectedBytes] of [[6, 65_536], [7, 786_432]]) {
    const url = new URL(host.calls[index].options.url)
    assert.equal(url.searchParams.get('size'), String(expectedBytes))
    await respond(host, index, new ArrayBuffer(expectedBytes), 'application/octet-stream')
  }
  for (const [index, expectedBytes] of [[8, 32_768], [9, 393_216]]) {
    assert.equal(host.calls[index].options.method, 'POST')
    assert.equal(host.calls[index].options.data?.byteLength, expectedBytes)
    await respond(host, index, textBytes(`size=${expectedBytes}\n`), 'text/plain', 201)
  }

  const outcome = await attempt
  assert.equal(outcome.status, 'succeeded')
  assert.equal(outcome.result.nodeId, preferred.nodeId)
  assert.equal(outcome.result.methodId, preferred.profiles.wifi.methodId)
  assert.equal(outcome.result.latencyMs, 100)
  assert.ok(Math.abs(outcome.result.downloadMbps - 34.07872) < 1e-9)
  assert.ok(Math.abs(outcome.result.uploadMbps - 17.03936) < 1e-9)
  assert.equal(host.calls.length, 10)
  for (const { options } of host.calls.slice(3)) {
    assert.equal(new URL(options.url).origin, ORIGIN)
    assert.ok(!options.url.includes(outcome.roundId))
  }
  assert.equal(host.writes, 1)
  assert.deepEqual(host.saved, [outcome.result])
  assert.doesNotMatch(JSON.stringify(host.saved), /117\.182\.103\.101|uapis\.cn|fixture\.example/)
})

test('损坏的出口配置降级到直接探测，协议失败可重试且旧回调不会推进', async (t) => {
  const host = await releaseRuntime(t, MANIFEST, '{')
  const attempt = host.home.start()
  await setImmediate()
  assert.equal(new URL(host.calls[0].options.url).pathname, '/hello')
  await respond(host, 0, textBytes('hello\n'))
  await respond(host, 1, textBytes('not ok'))
  const failed = await attempt
  assert.equal(failed.status, 'stopped')
  assert.equal(failed.reason, 'protocol')
  assert.equal(host.saved, undefined)

  const retry = host.home.start()
  await setImmediate()
  assert.equal(new URL(host.calls[2].options.url).pathname, '/hello')
  await respond(host, 1, textBytes('hello\n'))
  assert.equal(host.calls.length, 3)
  host.home.cancel()
  const cancelled = await retry
  assert.equal(cancelled.status, 'stopped')
  assert.notEqual(cancelled.roundId, failed.roundId)
  assert.equal(cancelled.reason, 'cancelled')
  assert.equal(host.calls[2].aborts, 1)
  assert.equal(host.saved, undefined)
})

test('离线开始不请求，切后台、断网和切网均取消在途请求', async (t) => {
  const host = await releaseRuntime(t, MANIFEST, EGRESS_CONFIG)
  host.connect('none')
  const offline = await host.home.start()
  assert.equal(offline.status, 'stopped')
  assert.equal(offline.reason, 'offline')
  assert.deepEqual(host.calls, [])

  const interrupts = [
    ['background', host.home.onAppHide],
    ['offline', () => host.connect('none')],
    ['network-changed', () => host.connect('4g')],
  ] as const
  for (const [reason, interrupt] of interrupts) {
    host.connect('wifi')
    const attempt = host.home.start()
    await setImmediate()
    const index = host.calls.length - 1
    assert.equal(host.calls[index].options.url, EGRESS_URL)
    interrupt()
    assert.equal(host.calls[index].aborts, 1)
    const outcome = await attempt
    assert.equal(outcome.status, 'stopped')
    assert.equal(outcome.reason, reason)
    await respond(host, index, textBytes('{}'), 'application/json')
    assert.equal(host.calls.length, index + 1)
  }
  assert.equal(host.saved, undefined)
})
