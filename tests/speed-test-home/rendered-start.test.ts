/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { harness, responseHeaders, textBytes } from '../speed-test-http/fixture.ts'
import { FIRST_NODE, HUB_APP, HUB_ORIGIN, HUB_ROUTE, hubFixture, hubNode, jsonFixture } from '../speed-test-http/hub-fixture.ts'

const pagePath = 'pages/index/index'
const cardPath = 'features/speed-test/ui/SpeedTestCard'
const noNode = 'ready:当前无可用测速节点，请稍后重试。'
const cancelled = 'ready:本次测速已取消'
const searching = 'running:connecting:searching'

async function buildHome(t: TestContext, enabled = false) {
  await mkdir('.tmp', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp', 'precision-speed-home-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = new Map([
    'VITE_PRECISION_SPEED_HUB_ORIGIN',
    'VITE_PRECISION_SPEED_HUB_APP',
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
  process.env.VITE_PRECISION_SPEED_HUB_ORIGIN = enabled ? HUB_ORIGIN : ''
  process.env.VITE_PRECISION_SPEED_HUB_APP = enabled ? HUB_APP : ''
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
  const pageWxml = read(`${pagePath}.wxml`)
  const pageCard = pageWxml.match(/<speed-test-card [^>]+>/)?.[0]
  assert.ok(pageCard)
  const statePath = pageCard.match(/\bstate="\{\{([\w.]+)\}\}"/)?.[1].split('.')
  assert.ok(statePath)
  const branches = [...cardWxml.matchAll(/<block wx:(?:if|elif|else)(?:="\{\{(\w+)\}\}")?><view class="speed-card__(running|result|ready)(?=[ "])/g)]
  assert.deepEqual(branches.map(branch => branch[2]), ['running', 'result', 'ready'])

  return { pageWxml, cardWxml, pageCard, statePath, branches }
}

type Connection = 'wifi' | '4g' | 'none'
type Data = Record<string, any>

async function renderHome(directory: string, connection: Connection, visible = true) {
  const { pageWxml, cardWxml, pageCard, statePath, branches } = readBuild(directory)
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
  async function show() {
    holdNetworkType = false
    pageDefinition.onShow.call(page)
    await setImmediate()
    holdNetworkType = true
  }
  if (visible) {
    await show()
  }
  else {
    await setImmediate()
  }
  const getCardState = () => structuredClone(statePath.reduce((data, key) => data[key], page.data))
  const cardDefinition = register(cardPath)
  const card = mount(cardDefinition, { state: getCardState(), unit: 'Mbps', connectionType: connection }, (name, detail) => {
    const handler = pageCard.match(new RegExp(`data-wi-${name}="([^"]+)"`))?.[1]
    assert.ok(handler)
    page.__weapp_vite_inline({ type: name, detail, currentTarget: { dataset: { wd: 1, wi: handler } } })
  })
  holdNetworkType = true
  const currentBranch = () => branches.find(([, condition]) => !condition || card.data[condition])?.[2]

  return {
    ...host,
    connections,
    navigation,
    show,
    hide: () => pageDefinition.onHide.call(page),
    closeUnitPicker() {
      const handler = pageWxml.match(/<action-overlay [^>]*title="测速单位"[^>]*data-wi-close="([^"]+)"/)?.[1]
      assert.ok(handler)
      page.__weapp_vite_inline({ type: 'close', currentTarget: { dataset: { wd: 1, wi: handler } } })
    },
    tapIpHint() {
      const handler = pageWxml.match(/<button class="[^"]*speed-home__ip-hint-button[^"]*"[^>]+data-wi-tap="([^"]+)"/)?.[1]
      assert.ok(handler)
      page.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wd: 1, wi: handler } } })
    },
    tap(button: 'start' | 'cancel' | 'unit') {
      const handler = cardWxml.match(new RegExp(`<button class="[^"]*speed-card__${button}\\b[^"]*"[^>]+data-wi-tap="([^"]+)"`))?.[1]
      assert.ok(handler)
      card.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wiTap: handler } } })
    },
    async ringIsAnimated() {
      await setImmediate()
      if (currentBranch() !== 'ready') {
        return false
      }
      const ringProp = pageCard.match(/animate-start-ring="\{\{(\w+)\}\}"/)?.[1]
      const readyMarkup = cardWxml.slice(branches[2].index)
      const ringClass = readyMarkup.match(/<image class="\{\{(\w+)\}\}[^">]*"[^>]+src="\/assets\/speed-test\/start-ring\.png"/)?.[1]
      assert.ok(ringProp && ringClass)
      const enabled = page.data[ringProp]
      card.data.animateStartRing = card.properties.animateStartRing = enabled
      cardDefinition.observers.animateStartRing.call(card, enabled)
      await setImmediate()
      const classes = card.data[ringClass].split(/\s+/)
      assert.ok(classes.includes('speed-card__start-ring'))
      return classes.includes('speed-card__start-ring--animated')
    },
    async frame() {
      await setImmediate()
      card.data.state = card.properties.state = getCardState()
      cardDefinition.observers.state.call(card, card.properties.state)
      await setImmediate()
      assert.equal(card.data.__wevuSetupReady, true)
      const branch = currentBranch()
      if (branch === 'ready') {
        return `ready:${card.data.actionHint}`
      }
      return branch === 'running' ? `running:${card.data.activePhase}:${card.data.activeConnectingStage ?? ''}` : branch
    },
  }
}

test('待测速圆环只在首页可见且可操作时循环，开始确认或显示无节点时恢复静态', async (t) => {
  const directory = await buildHome(t)
  const css = readFileSync(join(directory, `${cardPath}.wxss`), 'utf8')
  const mediaRule = css.match(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.speed-card__start-ring--animated[^{}]*\{\s*animation:\s*([\w-]+)\s+2\.5s ease-in-out infinite;?\s*\}\s*\}/)
  assert.ok(mediaRule)
  const [, animation] = mediaRule
  assert.equal([...css.matchAll(new RegExp(`\\banimation:\\s*${animation}\\b`, 'g'))].length, 1)
  const keyframes = css.match(new RegExp(`@keyframes\\s+${animation}\\s*\\{((?:[^{}]*\\{[^{}]*\\}\\s*)+)\\}`))?.[1]
  assert.ok(keyframes)
  assert.deepEqual(new Set(Array.from(keyframes.matchAll(/([\w-]+)\s*:/g), ([, name]) => name)), new Set(['opacity', 'transform']))

  const home = await renderHome(directory, 'wifi', false)
  assert.equal(await home.ringIsAnimated(), false)
  await home.show()
  assert.equal(await home.ringIsAnimated(), true)
  home.tap('unit')
  assert.equal(await home.ringIsAnimated(), false)
  home.closeUnitPicker()
  assert.equal(await home.ringIsAnimated(), true)
  home.hide()
  assert.equal(await home.ringIsAnimated(), false)
  await home.show()
  assert.equal(await home.ringIsAnimated(), true)
  home.tap('start')
  assert.equal(await home.frame(), 'ready:测速会消耗流量')
  assert.equal(await home.ringIsAnimated(), false)
  home.connections[0]('wifi')
  assert.equal(await home.frame(), 'ready:测速服务暂不可用，请稍后重试。')
  assert.equal(await home.ringIsAnimated(), false)
  assert.equal(home.calls.length, 0)
})

test('编译后的首页等待连接不闪现测量，失败可重试，前台切页继续同一轮', async (t) => {
  const home = await renderHome(await buildHome(t, true), 'wifi')
  const ready = 'ready:测速会消耗流量'
  assert.equal(await home.frame(), ready)
  assert.equal(home.calls.length, 0)
  home.tap('start')
  home.tap('start')
  assert.equal(home.connections.length, 1)
  assert.equal(await home.frame(), ready)
  home.connections[0]('wifi')
  assert.equal(await home.frame(), searching)
  assert.equal(home.calls[0].options.url, `${HUB_ROUTE}?network_type=wifi`)
  const unavailable = jsonFixture({ code: 'service_unavailable', message: 'fixture', details: null })
  home.calls[0].success(unavailable.data, unavailable.headers, 503)
  assert.equal(await home.frame(), noNode)

  home.tapIpHint()
  home.connections[1]('wifi')
  assert.equal(await home.frame(), searching)
  assert.equal(home.calls[1].options.url, `${HUB_ROUTE}?network_type=wifi&use_ip_hint=true`)
  home.hide()
  await home.show()
  assert.equal(await home.frame(), searching)
  assert.equal(home.calls.length, 2)
  const fixture = jsonFixture(hubFixture(hubNode(FIRST_NODE, 'node-a')))
  home.calls[1].success(fixture.data, fixture.headers)
  assert.equal(await home.frame(), searching)
  assert.equal(home.calls[2].options.url, `${FIRST_NODE}/hello`)
  const bytes = textBytes('hello\n')
  const headers = responseHeaders(bytes.byteLength, 'text/plain')
  home.advance(100)
  home.calls[2].success(bytes, headers)
  assert.equal(await home.frame(), 'running:latency:')
  home.tap('cancel')
  assert.equal(await home.frame(), cancelled)
  assert.equal(home.calls[3].aborts, 1)
  assert.deepEqual(home.navigation, [])
})
