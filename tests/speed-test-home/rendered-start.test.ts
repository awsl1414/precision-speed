/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { harness, ORIGIN, responseHeaders, textBytes, transportManifest } from '../speed-test-http/fixture.ts'

const pagePath = 'pages/index/index'
const cardPath = 'features/speed-test/ui/SpeedTestCard'
const noNode = 'ready:当前无可用测速节点，请稍后重试。'
const cancelled = 'ready:本次测速已取消'
const searching = 'running:connecting:searching'

async function buildHome(t: TestContext, manifest: object) {
  const directory = await mkdtemp(join(tmpdir(), 'precision-speed-home-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = new Map([
    'VITE_PRECISION_SPEED_TEST_MANIFEST',
    'VITE_PRECISION_SPEED_TEST_EGRESS',
    'VITE_PRECISION_SPEED_TEST_QUALIFICATION',
    'VITE_PRECISION_NETWORK_INFO_PUBLIC_IP',
    'VITE_PRECISION_AD_SPEED_TEST',
    'VITE_PRECISION_CLOUD_ENV',
  ].map(key => [key, process.env[key]]))
  for (const key of original.keys()) {
    process.env[key] = ''
  }
  process.env.VITE_PRECISION_SPEED_TEST_MANIFEST = JSON.stringify(manifest)
  try {
    const artifact = await buildTestArtifact({ outDir: directory })
    return artifact.miniprogramRootPath
  }
  finally {
    for (const [key, value] of original) {
      if (value === undefined) {
        delete process.env[key]
      }
      else {
        process.env[key] = value
      }
    }
  }
}

function readBuild(directory: string) {
  const read = (path: string) => readFileSync(join(directory, path), 'utf8')
  const cardWxml = read(`${cardPath}.wxml`)
  const pageCard = read(`${pagePath}.wxml`).match(/<speed-test-card [^>]+>/)?.[0]
  assert.ok(pageCard)
  const statePath = pageCard.match(/\bstate="\{\{([\w.]+)\}\}"/)?.[1].split('.')
  assert.ok(statePath)
  const branches = [...cardWxml.matchAll(/<block wx:(?:if|elif|else)(?:="\{\{(\w+)\}\}")?><view class="speed-card__(running|result|ready)(?=[ "])/g)]
  assert.deepEqual(branches.map(branch => branch[2]), ['running', 'result', 'ready'])

  return { directory, cardWxml, pageCard, statePath, branches }
}

type Connection = 'wifi' | '4g' | 'none'
type Data = Record<string, any>

async function renderHome(directory: string, connection: Connection) {
  const { cardWxml, pageCard, statePath, branches } = readBuild(directory)
  const host = harness()
  const connections: ((connection: Connection) => void)[] = []
  const navigation: string[] = []
  let holdNetworkType = false
  let definition: Data | undefined
  const context = createContext({
    Component: (options: Data) => definition = options,
    Behavior: (options: Data) => options,
    getCurrentPages: () => [],
    console,
    ArrayBuffer,
    Uint8Array,
    setTimeout: (callback: () => void, delayMs: number) => host.deps.clock.schedule(delayMs, callback),
    clearTimeout: (cancel?: () => void) => cancel?.(),
    Date: class extends Date {
      static now() { return 1_732_800_000_000 + host.deps.clock.now() }
    },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, windowHeight: 700, statusBarHeight: 20, screenHeight: 700 }),
      getMenuButtonBoundingClientRect: () => null,
      getStorageSync: () => '',
      getNetworkType({ success }: { success: (sample: { networkType: Connection }) => void }) {
        if (holdNetworkType) {
          connections.push(networkType => success({ networkType }))
        }
        else {
          success({ networkType: connection })
        }
      },
      request: host.deps.request,
      navigateTo: () => navigation.push('navigateTo'),
      redirectTo: () => navigation.push('redirectTo'),
      switchTab: () => navigation.push('switchTab'),
    },
  })
  const modules = new Map<string, { exports: unknown }>()
  function load(file: string) {
    const cached = modules.get(file)
    if (cached) {
      return cached.exports
    }
    const module = { exports: {} }
    modules.set(file, module)
    const evaluate = runInContext(`(function(require, module, exports){${readFileSync(file, 'utf8')}\n})`, context, { filename: file })
    evaluate((dependency: string) => load(resolve(dirname(file), dependency)), module, module.exports)
    return module.exports
  }
  function register(path: string) {
    definition = undefined
    load(join(directory, `${path}.js`))
    assert.ok(definition)
    return definition as Data
  }
  function mount(component: Data, properties: Data, triggerEvent?: (name: string, detail: unknown) => void) {
    const instance = {
      ...component.methods,
      properties,
      data: { ...component.data, ...properties },
      triggerEvent,
      setData(patch: Data, callback?: () => void) {
        for (const [path, value] of Object.entries(patch)) {
          const keys = path.split('.')
          const last = keys.pop()!
          const target = keys.reduce((data, key) => data[key] ??= {}, this.data)
          target[last] = value
        }
        callback?.()
      },
    }
    component.lifetimes.created?.call(instance)
    component.lifetimes.attached.call(instance)
    return instance as typeof instance & { __weapp_vite_inline: (event: unknown) => void }
  }
  const pageDefinition = register(pagePath)
  const page = mount(pageDefinition, {})
  pageDefinition.onShow.call(page)
  await setImmediate()
  const getCardState = () => structuredClone(statePath.reduce((data, key) => data[key], page.data))
  const cardDefinition = register(cardPath)
  const card = mount(cardDefinition, { state: getCardState(), unit: 'Mbps', connectionType: connection }, (name, detail) => {
    const handler = pageCard.match(new RegExp(`data-wi-${name}="([^"]+)"`))?.[1]
    assert.ok(handler)
    page.__weapp_vite_inline({ type: name, detail, currentTarget: { dataset: { wd: 1, wi: handler } } })
  })
  holdNetworkType = true

  return {
    ...host,
    connections,
    navigation,
    tap(button: 'start' | 'cancel') {
      const handler = cardWxml.match(new RegExp(`<button class="[^"]*speed-card__${button}\\b[^"]*"[^>]+data-wi-tap="([^"]+)"`))?.[1]
      assert.ok(handler)
      card.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wiTap: handler } } })
    },
    async frame() {
      await setImmediate()
      card.data.state = card.properties.state = getCardState()
      cardDefinition.observers.state.call(card, card.properties.state)
      await setImmediate()
      assert.equal(card.data.__wevuSetupReady, true)
      const [, , branch] = branches.find(([, condition]) => !condition || card.data[condition])!
      if (branch === 'ready') {
        return `ready:${card.data.actionHint}`
      }
      return branch === 'running' ? `running:${card.data.activePhase}:${card.data.activeConnectingStage ?? ''}` : branch
    },
  }
}

test('空清单和当前档位无候选时，编译后的首页从待测直接显示无节点提示', async (t) => {
  const manifest = transportManifest()
  const [node] = manifest.nodes
  for (const [name, nodes, connection, ready] of [
    ['空清单', [], 'wifi', 'ready:测速会消耗流量'],
    ['仅 Wi-Fi 档的清单遇到蜂窝网络', [{ ...node, profiles: { wifi: node.profiles.wifi } }], '4g', 'ready:测速会消耗流量，请留意流量套餐'],
  ] as const) {
    await t.test(name, async (t) => {
      const home = await renderHome(await buildHome(t, { ...manifest, nodes }), connection)
      const sequence = [await home.frame()]
      home.tap('start')
      home.tap('start')
      assert.equal(home.connections.length, 1)
      sequence.push(await home.frame())
      home.connections[0](connection)
      sequence.push(await home.frame())
      home.tap('start')
      sequence.push(await home.frame())
      home.connections[1](connection)
      sequence.push(await home.frame())
      assert.deepEqual(sequence, [ready, ready, noNode, noNode, noNode])
      assert.deepEqual(home.calls, [])
      assert.deepEqual(home.navigation, [])
    })
  }
})

test('探测失败仅显示一次选点，取消后的回执不覆盖重试，找到节点后进入正式测量', async (t) => {
  const home = await renderHome(await buildHome(t, transportManifest()), 'wifi')
  const sequence = [await home.frame()]
  home.tap('start')
  home.connections[0]('wifi')
  sequence.push(await home.frame())
  assert.ok(home.calls[0].options.url.startsWith(`${ORIGIN}/hello?`))
  home.calls[0].options.fail({ errMsg: 'request:fail fixture unreachable' })
  home.calls[0].options.complete()
  sequence.push(await home.frame())

  home.tap('start')
  home.connections[1]('wifi')
  sequence.push(await home.frame())
  home.tap('cancel')
  sequence.push(await home.frame())
  assert.equal(home.calls[1].aborts, 1)

  home.tap('start')
  const bytes = textBytes('hello\n')
  const headers = responseHeaders(bytes.byteLength, 'text/plain')
  home.calls[1].success(bytes, headers)
  sequence.push(await home.frame())
  home.connections[2]('wifi')
  sequence.push(await home.frame())
  home.advance(100)
  home.calls[2].success(bytes, headers)
  sequence.push(await home.frame())
  home.tap('cancel')
  sequence.push(await home.frame())
  assert.equal(home.calls.length, 4)
  assert.ok(home.calls.every(call => call.options.url.startsWith(`${ORIGIN}/hello?`)))
  assert.deepEqual(sequence, [
    'ready:测速会消耗流量',
    searching,
    noNode,
    searching,
    cancelled,
    cancelled,
    searching,
    'running:latency:',
    cancelled,
  ])
  assert.deepEqual(home.navigation, [])
})
