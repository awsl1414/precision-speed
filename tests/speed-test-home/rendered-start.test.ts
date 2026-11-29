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
import { harness, KIB, responseHeaders, textBytes } from '../speed-test-http/fixture.ts'
import { FIRST_NODE, HUB_APP, HUB_ORIGIN, HUB_ROUTE, hubFixture, hubNode, jsonFixture } from '../speed-test-http/hub-fixture.ts'

const pagePath = 'pages/index/index'
const cardPath = 'features/speed-test/ui/SpeedTestCard'
const ready = 'ready:测速会消耗流量'
const noNode = 'ready:当前无可用测速节点，请稍后重试。'
const cancelled = 'ready:本次测速已取消'
const searching = 'running:connecting:searching'

async function buildHome(t: TestContext, enabled = false, withAd = false) {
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
  process.env.VITE_PRECISION_AD_SPEED_TEST = withAd ? 'adunit-fixture' : ''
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

async function renderHome(directory: string, connection: Connection, visible = true, rejectCandidates?: 200 | 503) {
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
      createSelectorQuery() {
        const query = { select: () => query, fields: () => query, exec: (callback: (results: unknown[]) => void) => callback([null]) }
        return query
      },
      getStorageSync: () => '',
      getNetworkType({ success }: { success: (sample: { networkType: Connection }) => void }) {
        if (holdNetworkType) {
          connections.push(networkType => success({ networkType }))
        }
        else {
          success({ networkType: connection })
        }
      },
      request(options: Parameters<typeof host.deps.request>[0]) {
        const task = host.deps.request(options)
        if (rejectCandidates && options.url.startsWith(HUB_ROUTE)) {
          const fixture = jsonFixture(rejectCandidates === 503
            ? { code: 'service_unavailable', message: 'fixture', details: null }
            : hubFixture(hubNode('https://127.0.0.1', 'invalid-node')))
          host.calls.at(-1)!.success(fixture.data, fixture.headers, rejectCandidates)
        }
        return task
      },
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
  const projectedStatuses: string[] = []
  const setPageData = page.setData.bind(page)
  page.setData = (patch: Data, callback?: () => void) => {
    setPageData(patch)
    const state = getCardState()
    if (state?.status && state.status !== projectedStatuses.at(-1)) {
      projectedStatuses.push(state.status)
    }
    callback?.()
  }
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
    projectedStatuses,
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
    tap(button: 'start' | 'retest' | 'cancel' | 'cancel-wait' | 'unit') {
      const className = button === 'retest' ? 'result-button--primary' : button
      const handler = cardWxml.match(new RegExp(`<button class="[^"]*speed-card__${className}(?= |")[^"]*"[^>]+data-wi-tap="([^"]+)"`))?.[1]
      assert.ok(handler)
      card.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wiTap: handler } } })
    },
    async adSuppressedBySpeedTest() {
      await setImmediate()
      assert.equal(page.data.adEnabled, true)
      return page.data.speedTestActive
    },
    async startsDisabled() {
      await setImmediate()
      const key = pageCard.match(/start-disabled="\{\{(\w+)\}\}"/)?.[1]
      assert.ok(key)
      for (const className of ['start', 'result-button--primary']) {
        const start = cardWxml.match(new RegExp(`<button class="[^"]*speed-card__${className}(?= |")[^"]*"[^>]+>`))?.[0]
        assert.match(start ?? '', /disabled="\{\{startDisabled\}\}"/)
      }
      assert.ok(pageWxml.match(/<button class="speed-home__ip-hint-button\b[^>]+>/)?.[0].includes(`disabled="{{${key}}}"`))
      return page.data[key]
    },
    async resultNote() {
      assert.equal(await this.frame(), 'result')
      assert.match(cardWxml, /speed-card__result-note[^>]+>\{\{waitingForCandidates \? actionHint :/)
      return card.data.waitingForCandidates ? card.data.actionHint : undefined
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
      const waitingProp = pageCard.match(/waiting-for-candidates="\{\{(\w+)\}\}"/)?.[1]
      if (waitingProp) {
        const waiting = page.data[waitingProp]
        card.data.waitingForCandidates = card.properties.waitingForCandidates = waiting
        cardDefinition.observers.waitingForCandidates.call(card, waiting)
      }
      await setImmediate()
      assert.equal(card.data.__wevuSetupReady, true)
      const branch = currentBranch()
      assert.ok(branch)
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
  assert.ok(!home.projectedStatuses.includes('running'))
})

test('终态已渲染，同一时钟点按立即开始下一轮；离线和缺配置均不请求候选', async (t) => {
  const empty = await buildHome(t)
  const configured = await buildHome(t, true)
  for (const [directory, connection, expected] of [
    [empty, 'wifi', 'ready:测速服务暂不可用，请稍后重试。'],
    [configured, 'none', 'ready:当前网络不可用，请检查后重试。'],
  ] as const) {
    const home = await renderHome(directory, connection)
    for (let round = 0; round < 2; round++) {
      home.tap('start')
      assert.equal(home.connections.length, round + 1)
      home.connections[round](connection)
      assert.equal(await home.frame(), expected)
    }
    assert.equal(home.calls.length, 0)
    assert.ok(!home.projectedStatuses.includes('running'))
    assert.equal(home.pendingTimers(), 0)
  }
  for (const status of [200, 503] as const) {
    const home = await renderHome(configured, 'wifi', true, status)
    assert.equal(await home.frame(), ready)
    home.tap('start')
    home.tapIpHint()
    assert.equal(home.connections.length, 1)
    home.advance(30)
    home.connections[0]('wifi')
    assert.equal(await home.frame(), noNode)
    home.tapIpHint()
    home.tap('start')
    assert.equal(home.connections.length, 2)
    home.connections[1]('wifi')
    assert.equal(await home.frame(), noNode)
    assert.deepEqual(home.calls.map(call => call.options.url), [
      `${HUB_ROUTE}?network_type=wifi`,
      `${HUB_ROUTE}?network_type=wifi&use_ip_hint=true`,
    ])
    assert.ok(!home.projectedStatuses.includes('running'))
    assert.equal(home.pendingTimers(), 0)
  }
})

test('快慢候选失败、无适用候选和超时均保留原卡，不进入探测', async (t) => {
  const directory = await buildHome(t, true)
  for (const [status, payload, expected] of [
    [404, { code: 'not_found', message: 'fixture', details: null }, 'ready:测速服务暂不可用，请稍后重试。'],
    [503, { code: 'service_unavailable', message: 'fixture', details: null }, noNode],
    [200, hubFixture(hubNode('https://127.0.0.1', 'invalid-node')), noNode],
  ] as const) {
    const home = await renderHome(directory, 'wifi')
    for (const [round, delay] of [0, 30, 299, 300, 333, 1_999].entries()) {
      const before = await home.frame()
      home.tap('start')
      assert.equal(home.connections.length, round + 1)
      assert.equal(await home.frame(), before)
      home.connections[round]('wifi')
      assert.match(await home.frame(), /^ready:/)
      home.advance(delay)
      assert.match(await home.frame(), /^ready:/)
      const reply = jsonFixture(payload)
      home.calls[round].success(reply.data, reply.headers, status)
      assert.equal(await home.frame(), expected)
    }
    home.tap('start')
    home.connections[6]('wifi')
    assert.match(await home.frame(), /^ready:/)
    home.advance(2_000)
    assert.equal(await home.frame(), 'ready:连接超时，请检查网络后重试。')
    assert.equal(home.calls[6].aborts, 1)
    assert.deepEqual(home.calls.map(call => call.options.url), Array.from({ length: 7 }).fill(`${HUB_ROUTE}?network_type=wifi`))
    assert.ok(!home.projectedStatuses.includes('running'))
    assert.equal(home.pendingTimers(), 0)
  }
})

test('连接确认和候选在途保留画面，候选可立即取消，切页后合法候选进入选点及测量', async (t) => {
  const home = await renderHome(await buildHome(t, true, true), 'wifi')
  assert.equal(await home.frame(), ready)
  assert.equal(home.calls.length, 0)
  assert.equal(await home.startsDisabled(), false)
  home.tap('unit')
  assert.equal(await home.startsDisabled(), true)
  home.tap('start')
  assert.equal(home.connections.length, 0)
  home.closeUnitPicker()
  assert.equal(await home.startsDisabled(), false)
  home.tap('start')
  home.tap('start')
  assert.equal(home.connections.length, 1)
  assert.equal(await home.frame(), ready)
  assert.equal(await home.startsDisabled(), true)
  assert.equal(await home.adSuppressedBySpeedTest(), true)
  home.connections[0]('wifi')
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  assert.equal(await home.adSuppressedBySpeedTest(), true)
  assert.equal(home.calls[0].options.url, `${HUB_ROUTE}?network_type=wifi`)
  assert.equal(await home.startsDisabled(), true)
  home.tapIpHint()
  home.tap('start')
  assert.equal(home.calls.length, 1)
  home.tap('cancel-wait')
  assert.equal(await home.frame(), cancelled)
  assert.equal(home.calls[0].aborts, 1)
  assert.equal(home.pendingTimers(), 0)
  assert.equal(await home.adSuppressedBySpeedTest(), false)

  home.tapIpHint()
  home.connections[1]('wifi')
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  assert.equal(home.calls[1].options.url, `${HUB_ROUTE}?network_type=wifi&use_ip_hint=true`)
  home.hide()
  await home.show()
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  assert.equal(home.calls.length, 2)
  const fixture = jsonFixture(hubFixture(hubNode(FIRST_NODE, 'node-a')))
  home.calls[0].success(fixture.data, fixture.headers)
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  assert.equal(home.calls.length, 2)
  const limited = jsonFixture({ code: 'too_many_requests', message: 'late', details: null }, { 'Retry-After': '10' })
  home.calls[0].success(limited.data, limited.headers, 429)
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  home.calls[1].success(fixture.data, fixture.headers)
  assert.equal(await home.frame(), searching)
  assert.equal(home.calls[2].options.url, `${FIRST_NODE}/hello`)
  const bytes = textBytes('hello\n')
  const headers = responseHeaders(bytes.byteLength, 'text/plain')
  home.advance(100)
  home.calls[2].success(bytes, headers)
  assert.equal(await home.frame(), 'running:latency:')
  home.advance(350)
  assert.equal(await home.frame(), 'running:latency:')
  home.tap('cancel')
  assert.equal(await home.frame(), cancelled)
  assert.equal(home.calls[3].aborts, 1)
  assert.equal(home.pendingTimers(), 0)
  home.tap('start')
  assert.equal(home.connections.length, 3)
  home.connections[2]('wifi')
  assert.equal(await home.frame(), 'ready:正在连接测速服务')
  assert.equal(home.calls.length, 5)
  home.tap('cancel-wait')
  assert.equal(await home.frame(), cancelled)
  assert.deepEqual(home.navigation, [])
})

test('探测全失败后可重试，测量成功后同一时钟可重测，等待时保留原结果', async (t) => {
  const home = await renderHome(await buildHome(t, true), 'wifi')
  const reply = jsonFixture(hubFixture(hubNode(FIRST_NODE, 'node-a')))
  async function begin(index: number) {
    home.tap('start')
    assert.equal(home.connections.length, index + 1)
    home.connections[index]('wifi')
    assert.equal(await home.frame(), 'ready:正在连接测速服务')
    home.calls.at(-1)!.success(reply.data, reply.headers)
    assert.equal(await home.frame(), searching)
  }
  await begin(0)
  home.calls[1].success(textBytes('invalid\n'), {})
  assert.equal(await home.frame(), noNode)
  assert.equal(home.calls.length, 2)

  await begin(1)
  async function respond(data: ArrayBuffer, type: string, status = 200) {
    home.advance(100)
    home.calls.at(-1)!.success(data, responseHeaders(data.byteLength, type), status)
    return home.frame()
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(home.calls.at(-1)?.options.url, `${FIRST_NODE}/hello`)
    assert.equal(await respond(textBytes('hello\n'), 'text/plain'), i < 3 ? 'running:latency:' : 'running:download:')
  }
  for (const [bytes, next] of [[64 * KIB, 'download'], [768 * KIB, 'upload']] as const) {
    assert.equal(home.calls.at(-1)?.options.url, `${FIRST_NODE}/download?size=${bytes}`)
    assert.equal(await respond(new ArrayBuffer(bytes), 'application/octet-stream'), `running:${next}:`)
  }
  for (const [bytes, next] of [[32 * KIB, 'running:upload:'], [384 * KIB, 'result']] as const) {
    assert.equal(home.calls.at(-1)?.options.data?.byteLength, bytes)
    assert.equal(await respond(textBytes(`size=${bytes}\n`), 'text/plain', 201), next)
  }
  assert.equal(await home.startsDisabled(), false)
  const previousNote = await home.resultNote()
  home.tap('retest')
  home.tapIpHint()
  assert.equal(home.connections.length, 3)
  assert.equal(await home.resultNote(), previousNote)
  assert.equal(await home.startsDisabled(), true)
  home.connections[2]('wifi')
  assert.equal(await home.resultNote(), '正在连接测速服务')
  home.tap('retest')
  home.tapIpHint()
  assert.equal(home.connections.length, 3)
  assert.equal(home.calls.length, 12)
  assert.equal(home.calls[11].options.url, `${HUB_ROUTE}?network_type=wifi`)
  home.tap('cancel-wait')
  assert.equal(await home.frame(), cancelled)
  assert.equal(home.calls[11].aborts, 1)
  assert.equal(home.pendingTimers(), 0)
})

test('429 只按 Retry-After 阻止请求，到期和无等待头均不自动发起下一轮', async (t) => {
  const home = await renderHome(await buildHome(t, true), 'wifi')
  const limited = 'ready:测速选站请求过于频繁，请稍后重试。'
  async function start(index: number) {
    home.tap('start')
    assert.equal(home.connections.length, index + 1)
    home.connections[index]('wifi')
    await home.frame()
  }
  const failure = { code: 'too_many_requests', message: 'fixture', details: null }
  await start(0)
  const withDeadline = jsonFixture(failure, { 'Retry-After': '1' })
  home.calls[0].success(withDeadline.data, withDeadline.headers, 429)
  assert.equal(await home.frame(), limited)
  await start(1)
  home.advance(999)
  await start(2)
  assert.equal(await home.frame(), limited)
  assert.equal(home.calls.length, 1)
  home.advance(1)
  assert.equal(await home.frame(), limited)
  assert.equal(home.calls.length, 1)
  await start(3)
  assert.equal(home.calls.length, 2)
  const noDeadline = jsonFixture(failure)
  home.calls[1].success(noDeadline.data, noDeadline.headers, 429)
  assert.equal(await home.frame(), limited)
  home.advance(5_000)
  assert.equal(await home.frame(), limited)
  assert.equal(home.calls.length, 2)
  assert.equal(home.pendingTimers(), 0)
})
