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
import { withoutPrecisionEnv } from '../support/clean-env.ts'

const HUB_ORIGIN = 'https://hub.example.invalid'
const HUB_APP = 'ps-a'

const pagePath = 'pages/index/index'
const cardPath = 'features/speed-test/ui/SpeedTestCard'
const detailsPath = 'pages/network-info/index'
const rankingPath = 'pages/ranking/index'

async function buildHome(t: TestContext, enabled = false, withAd = false) {
  await mkdir('.tmp', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp', 'precision-speed-home-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // 闭锁断言要求产物里的 VITE_PRECISION_* 全部为空：必须先把键清单整体清零（取 clean-env 的权威
  // 清单，等于 `src` 实际读取的那 13 个键），再显式赋本场景需要的值。自建子集清单会漏掉
  // `.env.local` 注入的键，旁路分支（复用发行产物）会绕过清零，两者都让闭锁用例变成联调场景。
  return withoutPrecisionEnv(async () => {
    process.env.VITE_PRECISION_SPEED_HUB_ORIGIN = enabled ? HUB_ORIGIN : ''
    process.env.VITE_PRECISION_SPEED_HUB_APP = enabled ? HUB_APP : ''
    process.env.VITE_PRECISION_AD_SPEED_TEST = withAd ? 'adunit-fixture' : ''
    const artifact = await buildTestArtifact({ outDir: directory })
    return artifact.miniprogramRootPath
  })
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

async function renderHome(t: TestContext, directory: string, connection: Connection, visible = true, stored: Data = {}, cardProps: Data = {}, localIp: 'ok' | 'unsupported' | 'failed' = 'ok', signal: 'none' | 'android-without-strength' = 'none') {
  const { pageWxml, cardWxml, pageCard, statePath, branches } = readBuild(directory)
  const host = harness()
  const connections: ((connection: Connection) => void)[] = []
  const navigation: string[] = []
  const toasts: Data[] = []
  let holdNetworkType = false
  let requestAttempts = 0
  let loginAttempts = 0
  let localIpReads = 0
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
      // 局域网地址的三条宿主回执分别造出来：缺接口、调用 fail、正常回执。读取次数单独计数，
      // 用来断言「重进页面不重读」。
      ...(localIp === 'ok'
        ? { getLocalIPAddress: ({ success }: { success: (sample: { localip: string }) => void }) => {
            localIpReads++
            success({ localip: '192.168.1.4' })
          } }
        : {}),
      ...(localIp === 'failed'
        ? { getLocalIPAddress: ({ fail }: { fail: (result: { errMsg: string }) => void }) => {
            localIpReads++
            fail({ errMsg: 'getLocalIPAddress:fail 系统错误' })
          } }
        : {}),
      // Android 真机上「调用成功但回执没有 signalStrength」的形状：三个能力齐备，平台是 android，
      // 回执里只有 SSID/BSSID。用来验证编译后的页面把「系统未提供」与局域网失败同时写进提示。
      ...(signal === 'android-without-strength'
        ? {
            getDeviceInfo: () => ({ platform: 'android' }),
            startWifi: ({ success }: { success: (result: { errMsg: string }) => void }) => success({ errMsg: 'startWifi:ok' }),
            getConnectedWifi: ({ success }: { success: (result: Data) => void }) => success({
              wifi: { SSID: '测试网络', BSSID: '9C:14:63:44:32:22' },
              errMsg: 'getConnectedWifi:ok',
            }),
          }
        : {}),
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
      showToast: (options: Data) => toasts.push(options),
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
  const card = mount(cardDefinition, { state: getCardState(), unit: 'Mbps', connectionType: connection, ...cardProps }, (name, detail) => {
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
    get localIpReads() { return localIpReads },
    summary: () => structuredClone(page.data.summary),
    // 本轮读数：公开入口的任何分支（登录、取消、引导）都不允许改动它。
    cardState: () => getCardState(),
    toasts,
    // 闭锁产物没有真实公网自查入口，按装配层同一个公开接口接一个替身：只验证首页与详情读同一份地址，
    // 不发宿主请求。返回读取次数，用来断言测速与切页都不重发查询。
    wirePublicEgress(address: string) {
      // 平台装配与两个页面共用同一个 store，它随共享 vendor 产物一起编译。
      const network = load(join(directory, 'weapp-vendors/wevu-runtime.js')) as {
        networkInformation: { configurePublicIpReader: (source: { read: () => { promise: Promise<string>, abort: () => void } }) => void }
      }
      let reads = 0
      network.networkInformation.configurePublicIpReader({
        read() {
          reads++
          return { promise: Promise.resolve(address), abort() {} }
        },
      })
      return () => reads
    },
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
    // 结果页公开入口：按钮的 wx:if 由卡片反馈驱动，按编译出的条件直接求值，
    // 避免在测试里重抄一遍条件。入口在成功态必须渲染，不再依赖保存回执。
    publicPreviewRendered() {
      const condition = cardWxml.match(/<block wx:if="\{\{([^}]*)\}\}"><button class="[^"]*speed-card__result-button(?=[" ])/)?.[1]
      assert.ok(condition, '公开成绩按钮必须由条件控制，不能无条件渲染')
      // 在独立 vm 上下文里只求这一条条件，避免测试重抄条件或引入 eval。
      return runInContext(`Boolean(${condition})`, createContext({ feedback: card.data.feedback })) as boolean
    },
    tapPublicPreview() {
      const handler = cardWxml.match(/<block wx:if="\{\{[^}]*\}\}"><button class="[^"]*speed-card__result-button(?=[" ])[^"]*"[^>]+data-wi-tap="([^"]+)"/)?.[1]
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

test('实际编译详情页保留常驻告知且不挂手动查询入口，旧供应商配置不能启用网络请求', async (t) => {
  const directory = await buildHome(t, true, false)
  const markup = readFileSync(join(directory, `${detailsPath}.wxml`), 'utf8')
  // D-07 裁定公网出口默认展示，因此告知句不再以「点按查询」为前提，且页面没有查询按钮。
  assert.match(markup, /进入本页会自动获取本次连接的公网出口 IP/)
  assert.match(markup, /仅在本页显示/)
  assert.doesNotMatch(markup, /network-info__query/)
  assert.doesNotMatch(markup, /点按查询/)
  const home = await renderHome(t, directory, '4g')
  const detail = await home.openDetails()
  await setImmediate()
  assert.ok(Object.values(detail.data).some(value => Array.isArray(value)
    && value.some(field => field.key === 'publicIp' && field.text === '暂不可用' && !field.canCopy)
    && value.some(field => field.key === 'localIp' && field.text === '192.168.1.4' && field.canCopy)))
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
  assert.deepEqual(home.navigation, ['/history/pages/index'])
  assert.equal(home.requestAttempts, 0)
  assert.equal(home.loginAttempts, 0)
  assert.deepEqual(home.storageWrites, [])
})

test('待测速圆环只在首页可见且可操作时循环，开始确认或显示无节点时恢复静态', async (t) => {
  const directory = await buildHome(t)
  const css = readFileSync(join(directory, `${cardPath}.wxss`), 'utf8')
  const mediaRule = css.match(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.speed-card__start-ring--animated[^{}]*\{\s*animation:\s*([^;}]+)/)
  assert.ok(mediaRule)
  // 产物 CSS 会被压缩，animation 简写里的时长、缓动与动画名顺序不再固定，只取名字做后续断言。
  const [, shorthand] = mediaRule
  const animation = shorthand.split(/\s+/).find(token => token.startsWith('speed-card-ring-breathe'))
  assert.ok(animation)
  assert.equal([...css.matchAll(/(?:^|[;{\s])animation:\s*([^;}]+)/g)].filter(([, value]) => value.split(/\s+/).some(token => token.startsWith(animation))).length, 1)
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
  assert.deepEqual(home.navigation, ['/pages/network-info/index', '/history/pages/index'])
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

test('公开入口在成功态常驻：有回执直接进预览，没有回执时先走登录再说明缺口', async (t) => {
  const directory = await buildHome(t)
  const resultId = '11111111-1111-4111-8111-111111111111'
  const state = {
    status: 'succeeded',
    roundId: 'round-1',
    probeMs: 12,
    controlKind: 'socket',
    budgetLimited: {},
    result: { latencyMs: 23, downloadMbps: 433.93, uploadMbps: 42.05, completedAt: 1_796_083_199_000, networkType: 'wifi', nodeLabel: '上海测速节点' },
  }

  // 入口本身不认识回执：两轮都渲染，只有点击后的去向不同。
  const bound = await renderHome(t, directory, 'wifi', true, {}, {
    state,
    resultFeedback: { roundId: 'round-1', history: 'saved', canOpenPublicPreview: true, resultId },
  })
  assert.equal(bound.publicPreviewRendered(), true)
  const boundReadings = bound.cardState()
  bound.tapPublicPreview()
  await setImmediate()
  // 闭锁产物没有身份面：连有回执的轮次也卡在“先登录”上，不拿本机轮次键跳预览。
  assert.deepEqual(bound.navigation, [])
  assert.equal(bound.toasts.at(-1)?.title, '暂时无法核验登录状态，请稍后重试。')
  assert.deepEqual(bound.cardState(), boundReadings)

  const unbound = await renderHome(t, directory, 'wifi', true, {}, {
    state,
    resultFeedback: { roundId: 'round-1', history: 'saved', canOpenPublicPreview: true },
  })
  assert.equal(unbound.publicPreviewRendered(), true)
  const readings = unbound.cardState()
  unbound.tapPublicPreview()
  await setImmediate()
  assert.deepEqual(unbound.navigation, [])
  assert.equal(unbound.requestAttempts, 0)
  assert.equal(unbound.loginAttempts, 0)
  assert.equal(unbound.toasts.at(-1)?.title, '暂时无法核验登录状态，请稍后重试。')
  assert.deepEqual(unbound.cardState(), readings)

  // 登录成功后进公开预览的接线仍在产物里：目标页与私存 resultId 查询、成绩登录动作键。
  const pageJs = readFileSync(join(directory, `${pagePath}.js`), 'utf8')
  assert.match(pageJs, /history\/pages\/detail`?,?query:\{resultId/)
  assert.match(pageJs, /publish-score/)
})

function addressText(page: Data, key: string): string | undefined {
  for (const value of Object.values(page.data)) {
    if (!Array.isArray(value)) {
      continue
    }
    const field = value.find((item: Data) => item?.key === key)
    if (field) {
      return field.text
    }
  }
  return undefined
}

test('首页「当前网络」同时显示公网与局域网地址，切页与重进不重读', async (t) => {
  const directory = await buildHome(t, true)
  const homeMarkup = readFileSync(join(directory, `${pagePath}.wxml`), 'utf8')
  const home = await renderHome(t, directory, 'wifi')
  // 闭锁产物里两个字段都要在：公网按暂不可用呈现，局域网照常读取，不因一个失败藏起另一个。
  assert.deepEqual(home.summary(), { connection: 'Wi-Fi', signal: '暂不可用', publicIp: '暂不可用', localIp: '192.168.1.4' })
  assert.equal(home.localIpReads, 1, '进入首页读一次局域网地址')
  const networkBlock = homeMarkup.slice(homeMarkup.indexOf('speed-home__network-fields'))
  assert.match(networkBlock, /信号强度/)
  assert.match(networkBlock, /\{\{summary\.signal\}\}/)
  assert.match(networkBlock, /公网出口 IP/)
  assert.match(networkBlock, /\{\{summary\.publicIp\}\}/)
  assert.match(networkBlock, /局域网 IP/)
  assert.match(networkBlock, /\{\{summary\.localIp\}\}/)

  const publicReads = home.wirePublicEgress('8.8.4.4')
  await setImmediate()
  await setImmediate()
  assert.equal(publicReads(), 1)
  assert.deepEqual(home.summary(), { connection: 'Wi-Fi', signal: '暂不可用', publicIp: '8.8.4.4', localIp: '192.168.1.4' })
  assert.equal(home.localIpReads, 1, '取得公网地址不触发局域网重读')

  // 首页与详情页读同一份地址。
  const detail = await home.openDetails()
  await setImmediate()
  assert.equal(addressText(detail, 'publicIp'), '8.8.4.4')
  assert.equal(addressText(detail, 'localIp'), '192.168.1.4')

  // 回首页不重读，也不重新查询公网出口。
  await home.show()
  assert.deepEqual(home.summary().publicIp, '8.8.4.4', '重进页面仍展示已取得的公网地址')
  assert.equal(home.localIpReads, 1, '重进页面不重读局域网地址')
  assert.equal(publicReads(), 1, '重进页面不重新查询公网出口')
})

test('网络详情把「设备不支持」与「读取失败」显示成两个结论，不与「暂不可用」共用', async (t) => {
  const directory = await buildHome(t)

  const unsupported = await (await renderHome(t, directory, 'wifi', true, {}, {}, 'unsupported')).openDetails()
  await setImmediate()
  assert.equal(addressText(unsupported, 'localIp'), '设备不支持')
  // 两个字段各给一条结论：局域网 IP 那条不再遮住信号强度那条。本夹具没有 Wi-Fi 能力，
  // 信号强度因此是无原因分类，走那句笼统说明。
  assert.equal(unsupported.data.notice?.text, '当前设备不支持读取局域网 IP。 部分设备暂时无法读取实测信号强度。')

  const failed = await (await renderHome(t, directory, 'wifi', true, {}, {}, 'failed')).openDetails()
  await setImmediate()
  assert.equal(addressText(failed, 'localIp'), '读取失败')
  assert.equal(failed.data.notice?.text, '局域网 IP 读取失败，刷新后可重试。 部分设备暂时无法读取实测信号强度。')

  const ok = await (await renderHome(t, directory, 'wifi')).openDetails()
  await setImmediate()
  assert.equal(addressText(ok, 'localIp'), '192.168.1.4')
  assert.notEqual(addressText(unsupported, 'localIp'), addressText(failed, 'localIp'))
})

test('网络详情把「系统未提供」与局域网失败都写进提示，两条结论不互相覆盖', async (t) => {
  const directory = await buildHome(t)
  const both = await (await renderHome(t, directory, 'wifi', true, {}, {}, 'failed', 'android-without-strength')).openDetails()
  await setImmediate()
  assert.equal(both.data.summary?.signal, '系统未提供', '真机上成功回执没有强度时不再显示暂不可用')
  assert.equal(addressText(both, 'localIp'), '读取失败')
  const notice = String(both.data.notice?.text ?? '')
  assert.match(notice, /局域网 IP 读取失败/, '局域网结论保留')
  assert.match(notice, /Wi-Fi 已连接/, '信号强度的下一步不被另一条提示遮住')
  assert.match(notice, /精确位置/)
})

test('首页把局域网读取失败说成「读取失败」，也不因此藏起公网地址', async (t) => {
  const directory = await buildHome(t, true)

  const homeFailed = await renderHome(t, directory, 'wifi', true, {}, {}, 'failed')
  assert.equal(homeFailed.summary().localIp, '读取失败', '首页与详情页用同一个结论，不说成暂不可用')
  assert.notEqual(homeFailed.summary().localIp, '暂不可用')
  // 适配层每次读取只调用一次宿主接口，因此这里断言的是「失败后不再发起新的读取」。
  const localIpReads = homeFailed.localIpReads
  assert.ok(localIpReads > 0)
  await setImmediate()
  await setImmediate()
  assert.equal(homeFailed.localIpReads, localIpReads, '失败后不自动重试')
  assert.equal(homeFailed.summary().localIp, '读取失败', '失败态保持到用户刷新或切网')

  // 局域网失败不影响公网地址：两个字段各走各的结论。
  const publicReads = homeFailed.wirePublicEgress('8.8.4.4')
  await setImmediate()
  await setImmediate()
  assert.equal(publicReads(), 1)
  assert.deepEqual(
    { publicIp: homeFailed.summary().publicIp, localIp: homeFailed.summary().localIp },
    { publicIp: '8.8.4.4', localIp: '读取失败' },
  )

  const homeUnsupported = await renderHome(t, directory, 'wifi', true, {}, {}, 'unsupported')
  assert.equal(homeUnsupported.summary().localIp, '设备不支持')
  assert.notEqual(homeUnsupported.summary().localIp, homeFailed.summary().localIp, '两种原因给两个结论')
})
