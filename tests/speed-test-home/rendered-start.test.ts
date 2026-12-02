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
import { harness } from '../speed-test-http/fixture.ts'

const HUB_ORIGIN = 'https://hub.example.invalid'
const HUB_APP = 'ps-a'

const pagePath = 'pages/index/index'
const cardPath = 'features/speed-test/ui/SpeedTestCard'
const detailsPath = 'pages/network-info/index'
const rankingPath = 'pages/ranking/index'

async function buildHome(t: TestContext, enabled = false, withAd = false, legacyDetails = '') {
  if (process.env.PS_HOME_WECHAT_DIST) {
    assert.ok(enabled, '只有已配置的场景可复用发行产物')
    return resolve(process.env.PS_HOME_WECHAT_DIST)
  }
  await mkdir('.tmp', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp', 'precision-speed-home-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = new Map([
    'VITE_PRECISION_SPEED_HUB_TRUSTED',
    'VITE_PRECISION_SPEED_HUB_ORIGIN',
    'VITE_PRECISION_SPEED_HUB_APP',
    'VITE_PRECISION_SPEED_HUB_ENVIRONMENT',
    'VITE_PRECISION_SPEED_HUB_APP_ID',
    'VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS',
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
  process.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP = legacyDetails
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

async function renderHome(t: TestContext, directory: string, connection: Connection, visible = true, stored: Data = {}) {
  const { pageWxml, cardWxml, pageCard, statePath, branches } = readBuild(directory)
  const host = harness()
  const connections: ((connection: Connection) => void)[] = []
  const navigation: string[] = []
  let holdNetworkType = false
  let requestAttempts = 0
  let loginAttempts = 0
  const storageWrites: string[] = []
  const storageReads: string[] = []
  const legacyCatalogReads: string[] = []
  let definition: Data | undefined
  const context = createContext({
    App: () => {},
    Component: (options: Data) => definition = options,
    JSON: {
      stringify: JSON.stringify,
      parse(text: string) {
        if (String(text).includes('legacy-ranking-catalog-sentinel')) {
          legacyCatalogReads.push(text)
        }
        return JSON.parse(text)
      },
    },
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
      getStorageSync(key: string) {
        storageReads.push(key)
        return stored[key] ?? ''
      },
      setStorageSync(key: string) {
        storageWrites.push(key)
      },
      get cloud() {
        return assert.fail('首页、网络详情和匿名排行不能访问微信云')
      },
      getNetworkType({ success }: { success: (sample: { networkType: Connection }) => void }) {
        if (holdNetworkType) {
          connections.push(networkType => success({ networkType }))
        }
        else {
          success({ networkType: connection })
        }
      },
      getLocalIPAddress: ({ success }: { success: (sample: { localip: string }) => void }) => success({ localip: '192.168.1.4' }),
      request() {
        requestAttempts++
        assert.fail('未准入的测速及详情不可调用 wx.request')
      },
      connectSocket: () => assert.fail('未准入的测速不可调用 wx.connectSocket'),
      login() {
        loginAttempts++
        assert.fail('匿名测速及详情不可登录')
      },
      navigateTo: ({ url }: { url: string }) => navigation.push(url),
    },
  })
  t.after(() => {
    assert.deepEqual(legacyCatalogReads, [])
    assert.deepEqual(storageReads.filter(key => !['precision-speed:speed-unit:v1', 'precision-speed:speed-history:v1'].includes(key)), [])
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
  load(join(directory, 'app.js'))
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
    async openDetails() {
      holdNetworkType = false
      const detailDefinition = register(detailsPath)
      const detail = mount(detailDefinition, {})
      detailDefinition.onShow.call(detail)
      await setImmediate()
      return detail
    },
    async openRanking() {
      const rankingDefinition = register(rankingPath)
      const ranking = mount(rankingDefinition, {})
      rankingDefinition.onShow.call(ranking)
      await setImmediate()
      return ranking
    },
    get requestAttempts() { return requestAttempts },
    get loginAttempts() { return loginAttempts },
    storageReads,
    storageWrites,
    show,
    hide: () => pageDefinition.onHide.call(page),
    unload: () => pageDefinition.onUnload.call(page),
    async openTool(path: 'network-info' | 'history') {
      const tag = path === 'history'
        ? /(<button[^>]+>)(?:(?!<button)[\s\S])*?测速历史/.exec(pageWxml)?.[1]
        : /<button[^>]*aria-label="[^"]*查看详情[^"]*"[^>]*>/.exec(pageWxml)?.[0]
      const handler = tag?.match(/data-wi-tap="([^"]+)"/)?.[1]
      assert.ok(handler)
      page.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wd: 1, wi: handler } } })
      await setImmediate()
    },
    closeUnitPicker() {
      const handler = pageWxml.match(/<action-overlay [^>]*title="测速单位"[^>]*data-wi-close="([^"]+)"/)?.[1]
      assert.ok(handler)
      page.__weapp_vite_inline({ type: 'close', currentTarget: { dataset: { wd: 1, wi: handler } } })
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
      return page.data[key]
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

test('实际编译详情页保留告知和手动入口，旧供应商配置不能启用网络请求', async (t) => {
  const legacyDetails = JSON.stringify({
    enabled: true,
    version: 1,
    provider: '公网自查替身',
    approval: 'fixture-approval',
    disclosure: 'fixture-disclosure',
    domainRegistration: 'fixture-request-domain',
    verification: { ios: 'fixture-ios', android: 'fixture-android' },
    requestOrigins: ['https://retired-egress.example.com'],
    path: '/retired-details-ip',
  })
  const directory = await buildHome(t, true, false, legacyDetails)
  const markup = readFileSync(join(directory, `${detailsPath}.wxml`), 'utf8')
  assert.match(markup, /点按查询后，Precision Speed 的 Hub 服务将看到本次连接的公网出口 IP/)
  const query = markup.match(/<button[^>]*class="network-info__button network-info__query\b[^"]*"[^>]*>/)?.[0]
  assert.ok(query)
  const action = query.match(/disabled="\{\{(\w+)\.disabled\}\}"/)?.[1]
  const handler = query.match(/data-wi-tap="([^"]+)"/)?.[1]
  assert.ok(action && handler)
  const home = await renderHome(t, directory, '4g')
  const detail = await home.openDetails()
  assert.strictEqual(detail.data[action].disabled, true)
  assert.strictEqual(detail.data[action].label, '查询公网出口 IP')
  assert.ok(Object.values(detail.data).some(value => Array.isArray(value)
    && value.some(field => field.key === 'publicIp' && field.text === '暂不可用' && !field.canCopy)
    && value.some(field => field.key === 'localIp' && field.text === '192.168.1.4' && field.canCopy)))
  detail.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wd: 1, wi: handler } } })
  await setImmediate()
  assert.equal(home.requestAttempts, 0)
  assert.equal(home.loginAttempts, 0)
})

function containsText(value: unknown, text: string): boolean {
  if (typeof value === 'string') {
    return value.includes(text)
  }
  if (Array.isArray(value)) {
    return value.some(item => containsText(item, text))
  }
  return typeof value === 'object' && value !== null
    && Object.values(value).some(item => containsText(item, text))
}

test('同一编译的匿名排行入口读取本机读数与单位，刷新及重试不触发旧云且可前往历史', async (t) => {
  const directory = await buildHome(t, true)
  const markup = readFileSync(join(directory, `${rankingPath}.wxml`), 'utf8')
  const home = await renderHome(t, directory, 'wifi', true, {
    'precision-speed:speed-unit:v1': 'MB/s',
    'precision-speed:speed-history:v1': [{ id: 'local-v1-fixture', source: 'v1-local', nodeId: 'fixture-site-a', nodeLabel: '合成站点', completedAt: 1_732_800_000_000 - 1000, networkType: 'wifi', latencyMs: 28, downloadMbps: 10, uploadMbps: 4 }],
  })
  const ranking = await home.openRanking()
  // T25 把状态文案收进 state-copy 的 copy 对象；仍然要求该文案真实出现在页面数据里。
  assert.ok(containsText(ranking.data, '公开榜单暂不可用'))
  assert.ok(Object.values(ranking.data).includes('MB/s'))
  const statePath = markup.match(/<ranking-comparison\b[^>]* state="\{\{([\w.]+)\}\}"/)?.[1]
  assert.ok(statePath)
  const comparison = statePath.split('.').reduce((data, key) => data[key], ranking.data)
  assert.equal(comparison.status, 'registration')
  assert.equal(comparison.reading.downloadMbps, 10)
  assert.equal(comparison.canSend, false)
  for (const action of ['refresh', 'retry', 'history']) {
    const tag = markup.match(new RegExp(`<button[^>]*\\branking-${action}(?=[ "])[^>]*>`))?.[0]
    const handler = tag?.match(/data-wi-tap="([^"]+)"/)?.[1]
    assert.ok(handler)
    const reads = home.storageReads.length
    ranking.__weapp_vite_inline({ type: 'tap', currentTarget: { dataset: { wiTap: handler } } })
    await setImmediate()
    if (action !== 'history') {
      assert.ok(home.storageReads.slice(reads).includes('precision-speed:speed-history:v1'))
    }
  }
  assert.deepEqual(home.navigation, ['/pages/history/index'])
  assert.equal(home.requestAttempts, 0)
  assert.equal(home.loginAttempts, 0)
  assert.deepEqual(home.storageWrites, [])
})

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

  const home = await renderHome(t, directory, 'wifi', false)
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

test('已配置也保持真实入口闭锁；不禁用待测、单位或详情和历史入口', async (t) => {
  const directory = await buildHome(t, true, true)
  const { pageWxml } = readBuild(directory)
  assert.doesNotMatch(pageWxml, /按出口归属推荐并测速/)
  assert.match(pageWxml, /查看详情/)
  assert.match(pageWxml, /测速历史/)
  const home = await renderHome(t, directory, 'wifi')
  assert.equal(await home.startsDisabled(), false)
  home.tap('unit')
  assert.equal(await home.startsDisabled(), true)
  home.tap('start')
  assert.equal(home.connections.length, 0)
  home.closeUnitPicker()
  assert.equal(await home.startsDisabled(), false)
  for (const [i, connection] of (['wifi', 'none'] as const).entries()) {
    home.tap('start')
    home.tap('start')
    assert.equal(home.connections.length, i + 1)
    assert.equal(await home.adSuppressedBySpeedTest(), true)
    home.connections[i](connection)
    assert.equal(await home.frame(), connection === 'none'
      ? 'ready:当前网络不可用，请检查后重试。'
      : 'ready:测速服务暂不可用，请稍后重试。')
    assert.equal(await home.adSuppressedBySpeedTest(), false)
    assert.equal(await home.startsDisabled(), false)
  }
  await home.openTool('network-info')
  home.hide()
  home.tap('start')
  assert.equal(home.connections.length, 2)
  await home.show()
  await home.openTool('history')
  assert.deepEqual(home.navigation, ['/pages/network-info/index', '/pages/history/index'])
  home.tap('start')
  home.unload()
  home.connections[2]('wifi')
  await setImmediate()
  assert.equal(home.pendingTimers(), 0)
  assert.equal(home.requestAttempts, 0)
  assert.equal(home.loginAttempts, 0)
  assert.ok(home.storageReads.includes('precision-speed:speed-unit:v1'))
  assert.ok(!home.storageReads.includes('precision-speed:speed-history:v1'))
  assert.deepEqual(home.storageWrites, [])
})
