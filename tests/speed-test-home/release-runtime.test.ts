/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import type { NetworkDetails } from '../../src/features/network-info/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { toScoreReport } from '../../src/features/ranking/report.ts'
import { harness, KIB, ORIGIN, PUBLIC_IP_ORIGIN, publicIpLookupConfig, responseHeaders, textBytes, transportManifest } from '../speed-test-http/fixture.ts'

const EGRESS_ORIGIN = 'https://uapis.cn'
const EGRESS_URL = `${EGRESS_ORIGIN}/api/v1/network/myip`
const EGRESS_CONFIG = JSON.stringify({
  enabled: true,
  approval: 'fixture-approval',
  disclosure: 'fixture-disclosure',
  requestOrigins: [EGRESS_ORIGIN],
})
const MANIFEST = JSON.stringify(transportManifest())
const OFFICIAL_APP_ID = 'wx4019422773c0513e'
const QUALIFICATION_ORIGIN = 'https://qualify.fixture.example:8080'
const TRIAL = { appId: OFFICIAL_APP_ID, envVersion: 'trial' }

function qualificationConfig() {
  const { enabled: _enabled, profiles: _profiles, ...node } = transportManifest().nodes[0]
  return {
    kind: 'device-qualification',
    version: 1,
    revision: 'fixture-qualification-r1',
    domainRegistration: 'fixture-request-domain-record',
    requestOrigins: [QUALIFICATION_ORIGIN],
    profile: 'wifi',
    node: { ...node, nodeId: 'fixture-qualification', origin: QUALIFICATION_ORIGIN },
  }
}

interface QualificationHost {
  readonly input: string
  readonly account?: (() => unknown)
}

interface NetworkStatus {
  networkType: 'wifi' | '4g' | 'none'
  isConnected: boolean
}
type NetworkListener = (status: NetworkStatus) => void

async function releaseRuntime(t: TestContext, manifest?: string, egress?: string, qualification?: QualificationHost, publicIp?: string) {
  const output = await build({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    define: {
      'import.meta.env.VITE_PRECISION_SPEED_TEST_MANIFEST': JSON.stringify(manifest),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_EGRESS': JSON.stringify(egress),
      'import.meta.env.VITE_PRECISION_SPEED_TEST_QUALIFICATION': JSON.stringify(qualification?.input),
      'import.meta.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP': JSON.stringify(publicIp),
    },
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('./runtime-fixture.ts', import.meta.url)),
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
  const copied: string[] = []
  let connection: NetworkStatus['networkType'] = 'wifi'
  let writes = 0
  let randomCalls = 0
  let onNextRequest: (() => void) | undefined
  t.mock.method(Date, 'now', () => 1_732_800_000_000 + host.deps.clock.now())
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      getAccountInfoSync: qualification?.account,
      request(options: Parameters<typeof host.deps.request>[0]) {
        const task = host.deps.request(options)
        const callback = onNextRequest
        onNextRequest = undefined
        callback?.()
        return task
      },
      getRandomValues({ success, complete }: {
        success: (result: { randomValues: ArrayBuffer }) => void
        complete: () => void
      }) {
        randomCalls++
        const randomValues = new Uint8Array(16).fill(randomCalls).buffer
        success({ randomValues })
        complete()
      },
      getNetworkType({ success }: { success: (status: Pick<NetworkStatus, 'networkType'>) => void }) {
        success({ networkType: connection })
      },
      getLocalIPAddress({ success }: { success: (result: { localip: string }) => void }) {
        success({ localip: '192.168.1.17' })
      },
      onNetworkStatusChange: (listener: NetworkListener) => listeners.add(listener),
      offNetworkStatusChange: (listener: NetworkListener) => listeners.delete(listener),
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
    interruptNextRequest(callback: () => void) {
      onNextRequest = callback
    },
    connect(networkType: NetworkStatus['networkType']) {
      connection = networkType
      for (const listener of listeners) {
        listener({ networkType, isConnected: networkType !== 'none' })
      }
    },
    get saved() { return storage.get('precision-speed:speed-history:v1') },
    get writes() { return writes },
    get randomCalls() { return randomCalls },
    copied,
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

test('未配置独立自查时详情直接显示未启用，测速出口配置不会接通详情查询', async (t) => {
  const host = await releaseRuntime(t, undefined, EGRESS_CONFIG)
  let details: NetworkDetails | undefined
  t.after(host.network.subscribeDetails((snapshot) => {
    details = snapshot
  }))
  assert.deepEqual(details?.publicIp, { status: 'disabled' })
  host.network.refresh()
  await host.network.refreshPublicIp()
  await setImmediate()
  assert.deepEqual(details?.publicIp, { status: 'disabled' })
  assert.deepEqual(details?.summary, {
    connection: { status: 'available', value: 'wifi' },
    signal: { status: 'unavailable' },
    publicIp: { status: 'unavailable' },
  })
  assert.deepEqual(details?.localIp, { status: 'available', value: '192.168.1.17' })
  assert.deepEqual(host.calls, [])
})

test('详情公网自查独立触发，在测速和切网时取消且原始地址只在详情和剪贴板可用', async (t) => {
  const config = publicIpLookupConfig()
  const host = await releaseRuntime(t, MANIFEST, EGRESS_CONFIG, undefined, JSON.stringify(config))
  let details: NetworkDetails | undefined
  t.after(host.network.subscribeSummary(summary => assert.equal(summary.publicIp.status, 'unavailable')))

  await host.network.refreshPublicIp()
  assert.deepEqual(host.calls, [])
  const openDetails = () => host.network.subscribeDetails((snapshot) => {
    details = snapshot
  })
  const closeDetails = openDetails()
  t.after(closeDetails)
  host.network.refresh()
  await setImmediate()
  assert.deepEqual(details?.publicIp, { status: 'ready', provider: config.provider })
  assert.deepEqual(host.calls, [])

  const first = host.network.refreshPublicIp()
  const selfCheckUrl = `${PUBLIC_IP_ORIGIN}${config.path}`
  assert.equal(host.calls[0].options.url, selfCheckUrl)
  const round = host.home.start()
  assert.equal(host.calls[0].aborts, 1)
  assert.equal(details?.publicIp.status, 'paused')
  await host.network.refreshPublicIp()
  await first
  await setImmediate()
  assert.deepEqual(host.calls.map(call => call.options.url), [selfCheckUrl, EGRESS_URL])
  host.home.cancel()
  await round
  assert.equal(details?.publicIp.status, 'ready')
  assert.equal(host.calls.length, 2)

  const wifi = host.network.refreshPublicIp()
  host.connect('4g')
  await respond(host, 2, textBytes('{"ip":"8.8.4.4"}'), 'application/json')
  await wifi
  assert.equal(host.calls[2].aborts, 1)
  assert.equal(host.calls.length, 3)
  assert.equal(await host.network.copyAddress('publicIp'), 'unavailable')

  const cellular = host.network.refreshPublicIp()
  const ip = '2606:4700:0020:0000:0000:0000:0000:0071'
  await respond(host, 3, textBytes(JSON.stringify({ ip, region: 'fixture-region', isp: 'fixture-isp' })), 'application/json')
  await cellular
  assert.deepEqual(details?.publicIp, { status: 'available', provider: config.provider, value: ip })
  assert.equal(await host.network.copyAddress('publicIp'), 'copied')
  assert.deepEqual(host.copied, [ip])
  assert.equal(host.writes, 0)

  const retry = host.network.refreshPublicIp()
  closeDetails()
  t.after(openDetails())
  await respond(host, 4, textBytes(JSON.stringify({ ip })), 'application/json')
  await retry
  assert.equal(details?.publicIp.status, 'ready')
  assert.equal(host.calls[4].aborts, 1)
  assert.equal(host.calls.length, 5)
  assert.equal(await host.network.copyAddress('publicIp'), 'unavailable')
})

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
  const host = await releaseRuntime(t, JSON.stringify(manifest), EGRESS_CONFIG, {
    input: JSON.stringify(qualificationConfig()),
    account: () => ({ miniProgram: { ...TRIAL, envVersion: 'release' } }),
  })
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
  assert.doesNotMatch(outcome.roundId, /^local-/)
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
  assert.deepEqual(host.copied, [])
  assert.deepEqual(host.saved, [outcome.result])
  assert.doesNotMatch(JSON.stringify(host.saved), /117\.182\.103\.101|uapis\.cn|fixture\.example/)
})

test('验收入口默认关闭，丢失宿主信息时禁用混入的发布配置，发布宿主忽略试验候选', async (t) => {
  const config = qualificationConfig()
  const input = JSON.stringify(config)
  const account = () => ({ miniProgram: TRIAL })
  const cases: readonly [string, string | undefined, QualificationHost][] = [
    ['正式 AppID 的开发版', MANIFEST, { input, account: () => ({ miniProgram: { ...TRIAL, envVersion: 'develop' } }) }],
    ['其他 AppID 的体验版', MANIFEST, { input, account: () => ({ miniProgram: { ...TRIAL, appId: 'wxfixture' } }) }],
    ['缺少宿主 API', MANIFEST, { input }],
    ['宿主 API 抛出异常', MANIFEST, { input, account: () => { throw new Error('fixture') } }],
    ['宿主没有版本', MANIFEST, { input, account: () => ({ miniProgram: { appId: OFFICIAL_APP_ID } }) }],
    ['验收清单缺少运营方许可', MANIFEST, { input: JSON.stringify({ ...config, node: { ...config.node, approval: '' } }), account }],
    ['验收清单缺少域名登记', MANIFEST, { input: JSON.stringify({ ...config, domainRegistration: '' }), account }],
    ['验收节点域名不符', MANIFEST, { input: JSON.stringify({ ...config, requestOrigins: [ORIGIN] }), account }],
    ['未知验收清单版本', MANIFEST, { input: JSON.stringify({ ...config, version: 2 }), account }],
    ['发布输入误填验收变量', MANIFEST, { input: MANIFEST, account }],
    ['确认发布时使用空正式清单', undefined, { input, account: () => ({ miniProgram: { ...TRIAL, envVersion: 'release' } }) }],
    ['验收输入误填发布变量', input, { input: '' }],
    ['验收清单附带发布节点仍被发布解析器拒绝', JSON.stringify({ ...config, ...transportManifest() }), { input: '' }],
  ]
  for (const [name, manifest, qualification] of cases) {
    await t.test(name, async (t) => {
      const host = await releaseRuntime(t, manifest, EGRESS_CONFIG, qualification)
      const outcome = await host.home.start()
      assert.equal(outcome.status, 'stopped')
      assert.equal(outcome.reason, 'no-node')
      assert.deepEqual(host.calls, [])
      assert.deepEqual(host.copied, [])
      assert.equal(host.saved, undefined)
    })
  }
})

test('正式 AppID 体验版先跑四个小样本，第二次主动开始走产品全轮，结果仅限本机', async (t) => {
  const config = qualificationConfig()
  const host = await releaseRuntime(t, MANIFEST, EGRESS_CONFIG, {
    input: JSON.stringify(config),
    account: () => ({ miniProgram: TRIAL }),
  })
  assert.deepEqual(host.calls, [])
  assert.deepEqual(host.copied, [])
  assert.equal(host.randomCalls, 0)

  const small = host.home.start()
  assert.equal(host.home.start(), small)
  assert.equal(host.home.getSnapshot().state.status, 'running')
  await setImmediate()
  await respond(host, 0, textBytes('hello\n'))
  for (const [i, bytes] of [[1, KIB], [2, 2 * KIB]]) {
    assert.equal(new URL(host.calls[i].options.url).searchParams.get('size'), String(bytes))
    await respond(host, i, new ArrayBuffer(bytes), 'application/octet-stream')
  }
  assert.equal(host.calls[3].options.method, 'POST')
  assert.equal(host.calls[3].options.data?.byteLength, KIB)
  assert.deepEqual(new Uint8Array(host.calls[3].options.data!).slice(0, 3), Uint8Array.of(0, 128, 255))
  await respond(host, 3, textBytes('size=1024\n'), 'text/plain', 201)
  assert.equal((await small).status, 'samples-verified')
  assert.equal(host.calls.length, 4)
  assert.equal(host.saved, undefined)
  assert.equal(host.home.getSnapshot().state.status, 'idle')
  const evidence = JSON.parse(host.copied[0])
  assert.equal(evidence.phase, 'samples')
  assert.equal(evidence.revision, config.revision)
  assert.equal(evidence.networkType, 'wifi')
  assert.deepEqual(evidence.samples.map((sample: { bytes: number }) => sample.bytes), [6, KIB, 2 * KIB, KIB])

  const full = host.home.start()
  assert.equal(host.home.start(), full)
  await setImmediate()
  for (let i = 4; i < 8; i++) {
    await respond(host, i, textBytes('hello\n'))
  }
  for (const [i, bytes] of [[8, 64 * KIB], [9, 768 * KIB]]) {
    assert.equal(new URL(host.calls[i].options.url).searchParams.get('size'), String(bytes))
    await respond(host, i, new ArrayBuffer(bytes), 'application/octet-stream')
  }
  for (const [i, bytes] of [[10, 32 * KIB], [11, 384 * KIB]]) {
    assert.equal(host.calls[i].options.data?.byteLength, bytes)
    await respond(host, i, textBytes(`size=${bytes}\n`), 'text/plain', 201)
  }

  const outcome = await full
  assert.equal(outcome.status, 'succeeded')
  assert.equal(outcome.result.nodeId, config.node.nodeId)
  assert.equal(outcome.result.methodId, 'speedtest-cn-variable-wifi-v1')
  assert.match(outcome.roundId, /^local-/)
  assert.equal(host.randomCalls, 0)
  assert.equal(toScoreReport(outcome.result, { getCombination: () => assert.fail('不应查询可上报组合') }), null)
  assert.deepEqual(host.saved, [outcome.result])
  assert.equal(host.writes, 1)
  assert.equal(host.calls.length, 12)
  assert.ok(host.calls.every(({ options }) => new URL(options.url).origin === QUALIFICATION_ORIGIN))
  const fullEvidence = JSON.parse(host.copied[1])
  assert.equal(fullEvidence.phase, 'round')
  assert.equal(fullEvidence.samples.length, 8)
  assert.ok(fullEvidence.samples.every((sample: { elapsedMs: number }) => sample.elapsedMs === 100))
  assert.deepEqual(fullEvidence.outcome, outcome)
  assert.deepEqual(fullEvidence.preflight, evidence)
  assert.doesNotMatch(host.copied.join(' '), /fixture\.example|size=1024|uapis\.cn/)

  host.connect('wifi')
  const afterNetworkChange = host.home.start()
  await setImmediate()
  await respond(host, 12, textBytes('hello\n'))
  assert.equal(new URL(host.calls[13].options.url).searchParams.get('size'), String(KIB))
  host.home.cancel()
  assert.equal((await afterNetworkChange).status, 'stopped')
  assert.equal(host.calls[13].aborts, 1)
  assert.equal(host.writes, 1)
})

test('小样本隔离超限与取消，超时和迟到回调无法启动后续请求', async (t) => {
  const host = await releaseRuntime(t, undefined, undefined, {
    input: JSON.stringify(qualificationConfig()),
    account: () => ({ miniProgram: TRIAL }),
  })
  host.connect('4g')
  const outsideProfile = await host.home.start()
  assert.equal(outsideProfile.status, 'stopped')
  assert.equal(outsideProfile.reason, 'no-node')
  assert.deepEqual(host.calls, [])
  host.connect('wifi')

  const failed = host.home.start()
  await setImmediate()
  await respond(host, 0, textBytes('hello\n'))
  host.calls[1].headers(responseHeaders(10 * 1024 * KIB, 'application/octet-stream'), 200)
  const failedOutcome = await failed
  assert.equal(failedOutcome.status, 'stopped')
  assert.equal(failedOutcome.reason, 'protocol')
  assert.equal(host.calls[1].aborts, 1)

  for (const [reason, interrupt] of [
    ['cancelled', host.home.cancel],
    ['background', host.home.onAppHide],
    ['network-changed', () => host.connect('4g')],
  ] as const) {
    host.connect('wifi')
    const attempt = host.home.start()
    await setImmediate()
    const i = host.calls.length - 1
    interrupt()
    const outcome = await attempt
    assert.equal(outcome.status, 'stopped')
    assert.equal(outcome.reason, reason)
    assert.equal(host.calls[i].aborts, 1)
    await respond(host, i, textBytes('hello\n'))
    assert.equal(host.calls.length, i + 1)
  }

  host.connect('wifi')
  host.interruptNextRequest(() => host.connect('none'))
  const interruptedWhileOpening = await host.home.start()
  assert.equal(interruptedWhileOpening.status, 'stopped')
  assert.equal(interruptedWhileOpening.reason, 'offline')
  assert.equal(host.calls.at(-1)?.aborts, 1)

  host.connect('wifi')
  const timeout = host.home.start()
  const outcome = await timeout
  assert.equal(outcome.status, 'stopped')
  assert.equal(outcome.reason, 'timeout')
  assert.equal(host.calls.at(-1)?.aborts, 1)
  assert.equal(host.saved, undefined)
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
