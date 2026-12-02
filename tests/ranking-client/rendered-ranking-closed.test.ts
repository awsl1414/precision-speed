/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器。 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

// 排行页真实编译后挂载：固定装配闭锁时不登录、不请求，也不出现任何「本人」行。
type Data = Record<string, any>

const tick = () => setImmediate()
// 页面状态来自 vm 沙箱，跨 realm 的字面量不能用 deepEqual 直接比较。
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value))

async function artifact(t: TestContext) {
  // 验证固定装配闭锁；本机的 `.env.local` 会让产物变成联调装配，编译前先清空 VITE_*。
  return withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-ranking-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const result = await buildTestArtifact({ outDir: directory })
    return result.miniprogramRootPath
  })
}

function host(directory: string) {
  const forbiddenCalls: string[] = []
  const calls: string[] = []
  let definition: Data | undefined
  function forbid(api: string): never {
    forbiddenCalls.push(api)
    return assert.fail(`未准入调用：${api}`)
  }
  const context = createContext({
    App: (options: Data) => options.onLaunch({}),
    Component: (options: Data) => definition = options,
    Page: (options: Data) => definition = options,
    getCurrentPages: () => [],
    console,
    setTimeout,
    clearTimeout,
    Date,
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, screenHeight: 700, windowHeight: 700, statusBarHeight: 20 }),
      getMenuButtonBoundingClientRect: () => null,
      getStorageSync: () => '',
      setStorageSync: () => {},
      request: () => forbid('request'),
      login: () => forbid('login'),
      get cloud() { return forbid('cloud') },
      navigateTo: () => calls.push('navigateTo'),
      switchTab: () => calls.push('switchTab'),
      showToast: () => calls.push('showToast'),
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
  const definitions = new Map<string, Data>()
  function mount(path: string, properties: Data) {
    const file = join(directory, `${path}.js`)
    definition = undefined
    load(file)
    const component: Data | undefined = definition ?? definitions.get(file)
    assert.ok(component)
    definitions.set(file, component)
    const instance = {
      ...component.methods,
      properties,
      data: { ...component.data, ...properties },
      triggerEvent: () => {},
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
    component.lifetimes.created?.call(instance)
    component.lifetimes.attached.call(instance)
    component.onShow.call(instance)
    const wxml = readFileSync(join(directory, `${path}.wxml`), 'utf8')
    function state(name: string): any {
      const holder = instance.__wevu?.setupState?.[name]
      return holder && typeof holder === 'object' && 'value' in holder ? holder.value : holder
    }
    return { data: instance.data, state, wxml, close: () => {
      component.onUnload?.call(instance)
      component.lifetimes.detached?.call(instance)
    } }
  }
  load(join(directory, 'app.js'))
  return { mount, forbiddenCalls, calls }
}

// 固定装配（无 Hint 环境变量注入）时排行页只显示闭锁提示：不查询登录、不读本人成绩。
// 撤回入口依赖 Hub 本人成绩，没有会话时页面不得凭空出现「本人」行或撤回按钮。
test('排行页固定装配闭锁：不请求、不登录，也没有本人行与撤回入口', async (t) => {
  const f = host(await artifact(t))
  const page = f.mount('pages/ranking/index', {})
  t.after(page.close)
  await tick()
  assert.deepEqual(f.forbiddenCalls, [])
  assert.deepEqual(f.calls, [])
  assert.equal(page.state('withdrawalSnapshot').status, 'unavailable')
  assert.deepEqual(snapshot(page.state('withdrawalSnapshot').rows), [])
  assert.equal(page.state('withdrawalStage'), 'idle')
  assert.equal(page.state('withdrawalSheet'), null)
  assert.deepEqual(snapshot(page.state('rows')), [])
  // T25 把文案收进 state-copy：闭锁时状态卡标题来自 boardCopy。
  assert.equal(page.state('copy').notice?.title, '公开榜单暂不可用')
  assert.equal(page.state('copy').skeleton, false)
  // 撤回入口随模板编译进产物，但本人行只在有 Hub 投影的公开标识时出现。
  assert.match(page.wxml, /ranking-row__withdraw/)
  assert.equal(page.state('ownPublicationIds').size, 0)
})
