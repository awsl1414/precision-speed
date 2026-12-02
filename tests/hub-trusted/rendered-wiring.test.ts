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

// 编译真实入口，切换联调门，验证页面确实经受信装配取得候选端口，
// 且默认闭锁时零请求。这里不连接任何 Hub。
const HUB_ORIGIN = 'https://hub.example.invalid'
const HUB_APP = 'ps-a'
const HUB_ENVIRONMENT = 'fixture-deploy'
const HUB_APP_ID = '00000000-0000-4000-8000-000000000001'

const rankingPath = 'pages/ranking/index'
const historyPath = 'pages/history/index'
const aboutPath = 'pages/about/index'

type Data = Record<string, any>

const envKeys = [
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
]

async function build(t: TestContext, trusted: boolean) {
  if (process.env.PS_HUB_WIRING_DIST) {
    assert.ok(trusted, '只有已配置的场景可复用发行产物')
    return resolve(process.env.PS_HUB_WIRING_DIST)
  }
  const original = new Map(envKeys.map(key => [key, process.env[key]]))
  for (const key of envKeys) {
    process.env[key] = ''
  }
  if (trusted) {
    process.env.VITE_PRECISION_SPEED_HUB_TRUSTED = '1'
    process.env.VITE_PRECISION_SPEED_HUB_ORIGIN = HUB_ORIGIN
    process.env.VITE_PRECISION_SPEED_HUB_APP = HUB_APP
    process.env.VITE_PRECISION_SPEED_HUB_ENVIRONMENT = HUB_ENVIRONMENT
    process.env.VITE_PRECISION_SPEED_HUB_APP_ID = HUB_APP_ID
  }
  await mkdir('.tmp', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp', 'precision-hub-wiring-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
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

interface RequestCall {
  readonly url: string
  readonly method: string
  readonly header: Record<string, string>
}

function host(directory: string) {
  const requests: RequestCall[] = []
  const navigation: string[] = []
  let definition: Data | undefined
  let loginCalls = 0
  const storage = new Map<string, unknown>()
  const timers = new Set<{ at: number, callback: () => void }>()
  const clock = 0
  const context = createContext({
    App: () => {},
    Component: (options: Data) => definition = options,
    Page: (options: Data) => definition = options,
    Behavior: (options: Data) => options,
    getCurrentPages: () => [],
    console,
    ArrayBuffer,
    Uint8Array,
    Promise,
    setTimeout(callback: () => void, delay: number) {
      const timer = { at: clock + delay, callback }
      timers.add(timer)
      return timer
    },
    clearTimeout(timer?: { callback: () => void }) {
      if (timer) {
        timers.delete(timer)
      }
    },
    Date: class extends Date {
      static now() { return 1_795_850_000_000 }
    },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, windowHeight: 700, statusBarHeight: 20, screenHeight: 700 }),
      getMenuButtonBoundingClientRect: () => null,
      createSelectorQuery() {
        const query = { select: () => query, fields: () => query, exec: (callback: (value: unknown[]) => void) => callback([null]) }
        return query
      },
      getStorageSync: (key: string) => storage.get(key) ?? '',
      setStorageSync(key: string, value: unknown) {
        storage.set(key, value)
      },
      removeStorageSync(key: string) {
        storage.delete(key)
      },
      getNetworkType({ success }: { success: (sample: { networkType: string }) => void }) {
        success({ networkType: 'wifi' })
      },
      getLocalIPAddress({ success }: { success: (result: { localip: string }) => void }) {
        success({ localip: '192.0.2.1' })
      },
      login() {
        loginCalls++
      },
      request(options: {
        url: string
        method: string
        header: Record<string, string>
        success: (response: Data) => void
        fail: (error: Data) => void
      }) {
        requests.push({ url: options.url, method: options.method, header: options.header })
        // 不自动回应：页面应停在加载态，证明请求已由受信端口发出。
        return { abort() {}, onHeadersReceived() {}, offHeadersReceived() {} }
      },
      navigateTo: ({ url }: { url: string }) => navigation.push(url),
      switchTab: ({ url }: { url: string }) => navigation.push(url),
      showToast: () => {},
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
  load(join(directory, 'app.js'))

  function mount(path: string, options: Data = {}) {
    definition = undefined
    load(join(directory, `${path}.js`))
    const component: Data | undefined = definition
    assert.ok(component, `${path} 应定义页面`)
    const instance = {
      ...component.methods,
      properties: {},
      data: { ...component.data },
      triggerEvent() {},
      setData(patch: Data, callback?: () => void) {
        for (const [key, value] of Object.entries(patch)) {
          const keys = key.replace(/\[(\d+)\]/g, '.$1').split('.')
          const last = keys.pop()!
          const target = keys.reduce((data, part) => data[part] ??= {}, this.data)
          target[last] = value
        }
        callback?.()
        return Promise.resolve()
      },
    }
    component.lifetimes?.created?.call(instance)
    component.lifetimes?.attached?.call(instance)
    component.onLoad?.call(instance, options)
    const show = () => component.onShow?.call(instance)
    show()
    return {
      state(name: string): any {
        const holder = instance.__wevu?.setupState?.[name]
        return holder && typeof holder === 'object' && 'value' in holder ? holder.value : holder
      },
      show,
      close() {
        component.onUnload?.call(instance)
        component.lifetimes?.detached?.call(instance)
      },
    }
  }

  const vendor = load(join(directory, 'weapp-vendors/wevu-runtime.js')) as Data
  return {
    requests,
    navigation,
    mount,
    vendor,
    directory,
    get loginCalls() {
      return loginCalls
    },
  }
}

const tick = () => setImmediate()

test('联调门关闭：排行与历史均零请求、零登录，保持原闭锁展示', async (t) => {
  const f = host(await build(t, false))
  const ranking = f.mount(rankingPath)
  t.after(ranking.close)
  await tick()
  assert.equal(f.requests.length, 0)
  assert.equal(ranking.state('snapshot').board.status, 'unconfigured')

  const history = f.mount(historyPath)
  t.after(history.close)
  await tick()
  assert.equal(f.requests.length, 0)
  assert.equal(history.state('remoteStatus'), 'unavailable')
  assert.equal(f.loginCalls, 0)
})

test('联调门开启：排行页经受信端口发出精确匿名榜单 GET，未登录不触发登录', async (t) => {
  const f = host(await build(t, true))
  const ranking = f.mount(rankingPath)
  t.after(ranking.close)
  await tick()
  assert.equal(f.requests.length, 1)
  const [call] = f.requests
  assert.equal(call.method, 'GET')
  assert.equal(call.url, `${HUB_ORIGIN}/api/v1/apps/${HUB_APP}/precision-speed/leaderboard?limit=20`)
  assert.equal(Object.keys(call.header).some(name => /authorization|cookie/i.test(name)), false)
  assert.equal(ranking.state('snapshot').board.status, 'loading')
  assert.equal(f.loginCalls, 0)
})

test('联调门开启但无会话：历史页保持远端不可用且不发业务请求', async (t) => {
  const f = host(await build(t, true))
  const history = f.mount(historyPath)
  t.after(history.close)
  await tick()
  assert.equal(history.state('remoteStatus'), 'unavailable')
  assert.equal(f.requests.length, 0)
  assert.equal(f.loginCalls, 0)
})

test('说明页设置：受信装配下显示成绩上报开关，读取走本人成绩出口且零登录', async (t) => {
  const f = host(await build(t, true))
  const about = f.mount(aboutPath)
  t.after(about.close)
  await tick()
  // 未登录时读开关由成绩出口自行拒绝，不得触发 wx.login 或匿名请求。
  assert.equal(f.loginCalls, 0)
  assert.equal(f.requests.length, 0)
  assert.equal(about.state('reportingAvailable'), true)
  assert.match(readFileSync(join(f.directory, `${aboutPath}.wxml`), 'utf8'), /成绩上报/)
})

test('说明页设置：联调门关闭时不显示上报开关', async (t) => {
  const f = host(await build(t, false))
  const about = f.mount(aboutPath)
  t.after(about.close)
  await tick()
  assert.equal(about.state('reportingAvailable'), false)
  assert.equal(f.requests.length, 0)
  assert.equal(f.loginCalls, 0)
})
