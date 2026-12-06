import type { TestContext } from 'node:test'
import type { CommunitySources } from '../../src/features/community-author/sources.ts'
import type { IdentityAction, IdentityCredential, IdentityPrompt, IdentitySnapshot, IdentityState, IdentitySurface } from '../../src/features/identity/contracts.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { createIdentityGate } from '../../src/features/identity/gate.ts'
import { tabPaths } from '../../src/platform/wechat/navigation.ts'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

type Data = Record<string, any>

/*
 * 列表页的「发帖」经 `gate.guardOperation` 拦截，提示落在身份面。页面不订阅身份面时，
 * 用户点发帖看不到任何东西，而那条提示会滞留到下一个订阅身份面的页面（详情页）才画出来。
 * 这条只能从页面接线观察：夹具把真实列表页编译运行，只把「后端从哪来」换成合成端口，
 * 并用替身页面暴露 `getTabBar`，顺带锁住提示出现时原生底栏的显隐。
 */

const listPath = 'pages/community/index'
const composePath = 'community/pages/compose'
const tabPagePath = tabPaths.community

const credential: IdentityCredential = { sessionToken: 'hub:1:member', expiresAtMs: Number.MAX_SAFE_INTEGER }
const validSession: IdentityState = { status: 'valid', identity: { nickname: '成员', canModerate: false } }

/** 合成身份面：与 Hub 身份同形，`ensureSession` 把提示写进快照并广播，登录成功后先清提示再结算。 */
function identityFixture() {
  let prompt: IdentityPrompt | null = null
  let session: IdentityState = { status: 'guest' }
  let access: IdentityCredential | null = null
  let pending: ((result: { status: 'cancelled' } | { status: 'confirm-again' }) => void) | undefined
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const calls = { ensureSession: [] as IdentityAction[], login: 0, cancelLogin: 0 }

  function publish() {
    const snapshot: IdentitySnapshot = { session, prompt }
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  function settle(result: { status: 'cancelled' } | { status: 'confirm-again' }) {
    const resolve = pending
    pending = undefined
    // 与 `hub-identity.ts` 的 `settlePending()` 同序：先清提示再广播，订阅方看到的已是关闭态。
    prompt = null
    resolve?.(result)
    publish()
  }

  const surface: IdentitySurface = {
    ensureSession(action) {
      calls.ensureSession.push(action)
      if (access) {
        return Promise.resolve({ status: 'ready', credential: access })
      }
      return new Promise((resolve) => {
        pending = resolve
        prompt = { status: 'prompt', action, description: '登录后继续' }
        publish()
      })
    },
    currentSession: () => session,
    currentCredential: () => access,
    refreshSession: () => Promise.resolve(session),
    invalidateSession() {},
    getSnapshot: () => ({ session, prompt }),
    subscribe(listener) {
      listeners.add(listener)
      listener({ session, prompt })
      return () => listeners.delete(listener)
    },
    async login() {
      calls.login++
      const current = prompt
      if (!current || current.status === 'logging-in') {
        return
      }
      prompt = { status: 'logging-in', action: current.action, description: current.description }
      publish()
      access = credential
      session = validSession
      settle({ status: 'confirm-again' })
    },
    cancelLogin() {
      calls.cancelLogin++
      if (pending) {
        settle({ status: 'cancelled' })
      }
    },
  }

  return { surface, calls }
}

/** 合成来源：真实 gate 与真实页面，只有读写端口是替身。 */
function sourcesFixture(identity: IdentitySurface): CommunitySources {
  return {
    identity,
    gate: createIdentityGate(identity),
    reads: {
      list: () => Promise.resolve({ items: [], nextCursor: null, asOfMs: 1 }),
      post: () => Promise.reject(new Error('unused')),
      replies: () => Promise.reject(new Error('unused')),
    },
    author: {
      mine: () => Promise.reject(new Error('unused')),
      myPost: () => Promise.reject(new Error('unused')),
      draftStatus: () => Promise.reject(new Error('unused')),
    },
    confirmations: () => ({
      confirm: () => Promise.resolve({ status: 'ignored' as const }),
      login: () => {},
      cancelLogin: () => {},
      dispose: () => {},
    }),
    confirmGuestRead: () => {},
    scoreAttachmentNotice: undefined,
  } as unknown as CommunitySources
}

async function artifact(t: TestContext) {
  return withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-community-list-login-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const result = await buildTestArtifact({ outDir: directory, configFile: resolve('tests/community-client-write/community-list-login-prompt.config.ts') })
    return result.miniprogramRootPath
  })
}

function host(directory: string) {
  const identity = identityFixture()
  const sources = sourcesFixture(identity.surface)
  const tabBarPatches: Data[] = []
  const navigation: string[] = []
  const toasts: string[] = []
  // 列表页是 tab 页：`syncTabBar` 只按顶端页面的 `route` 找底栏，找到才改数据。
  const currentPage = {
    route: tabPagePath,
    getTabBar: (callback: (tabBar: { setData: (patch: Data) => void }) => void) => {
      callback({ setData: (patch: Data) => tabBarPatches.push(patch) })
    },
  }
  let definition: Data | undefined
  const context = createContext({
    App: () => {},
    Page: (value: Data) => definition = value,
    Component: (value: Data) => definition = value,
    Behavior: (value: Data) => value,
    getCurrentPages: () => [currentPage],
    console,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    __communityListHost: { sources },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, windowHeight: 700, statusBarHeight: 20, screenHeight: 700 }),
      getMenuButtonBoundingClientRect: () => null,
      createSelectorQuery() {
        const query = { select: () => query, fields: () => query, exec: (callback: (value: unknown[]) => void) => callback([null]) }
        return query
      },
      getStorageSync: () => '',
      setStorageSync: () => {},
      showToast: (options: { title: string }) => toasts.push(options.title),
      navigateTo: (options: { url: string }) => navigation.push(options.url),
      navigateBack: () => {},
      switchTab: () => {},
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

  function mount(path: string, pageOptions: Data = {}) {
    definition = undefined
    load(join(directory, `${path}.js`))
    const component: Data | undefined = definition
    assert.ok(component, `${path} 应定义页面`)
    const instance: Data = {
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
    component.onLoad?.call(instance, pageOptions)
    component.onShow?.call(instance)
    const live: Data = instance.__wevu?.proxy
    assert.ok(live, 'wevu 应挂载 setup 代理')
    return {
      live,
      state(name: string): any {
        const holder = instance.__wevu?.setupState?.[name]
        return holder && typeof holder === 'object' && 'value' in holder ? holder.value : holder
      },
      close() {
        component.onUnload?.call(instance)
        component.lifetimes?.detached?.call(instance)
      },
    }
  }

  return { mount, identity, sources, tabBarPatches, navigation, toasts }
}

const tick = () => setImmediate()
/** 页面状态在 vm 域内生成，深比较前先转回本域形态。 */
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value))

test('列表页：模板把身份面的登录提示画在本页，不只订阅不上屏', async (t) => {
  const root = await artifact(t)
  const pageJson = JSON.parse(readFileSync(resolve(root, `${listPath}.json`), 'utf8')) as { usingComponents: Record<string, string> }
  assert.equal(pageJson.usingComponents['identity-login'], '/features/identity/IdentityLogin', '列表页必须渲染登录弹层')
  const wxml = readFileSync(resolve(root, `${listPath}.wxml`), 'utf8')
  assert.match(wxml, /<identity-login[^>]*prompt="\{\{prompt\}\}"/, '弹层的提示来自页面订阅到的身份面快照')
})

test('列表页：未登录点发帖，提示在本页上屏并盖住原生底栏；取消后收起', async (t) => {
  const f = host(await artifact(t))
  const view = f.mount(listPath)
  t.after(view.close)
  await tick()
  assert.deepEqual(snapshot(f.tabBarPatches), [{ selected: tabPagePath, covered: false }], '初始不盖底栏')
  assert.equal(view.state('prompt'), null, '初始没有提示')

  // 点「发帖」：需要登录，gate 弹提示，提示必须落在当前页。
  const opening = view.live.compose()
  await tick()
  assert.equal(view.state('prompt')?.action, 'publish-post', '列表页自己消费身份面的提示')
  assert.deepEqual(snapshot(f.identity.surface.getSnapshot().prompt), snapshot(view.state('prompt')), '页面看到的正是身份面那条提示')
  assert.deepEqual(snapshot(f.tabBarPatches.at(-1)), { selected: tabPagePath, covered: true }, '提示出现即盖住原生底栏')
  assert.deepEqual(snapshot(f.navigation), [], '未登录不得打开发帖页')

  // 「稍后」：身份面收回提示，列表页随之收起，不发提示也不跳转。
  view.live.cancelLogin()
  await opening
  assert.equal(view.state('prompt'), null)
  assert.equal(f.identity.surface.getSnapshot().prompt, null, '取消后身份面不再挂着这条提示')
  assert.deepEqual(snapshot(f.tabBarPatches.at(-1)), { selected: tabPagePath, covered: false }, '提示收起后恢复底栏')
  assert.deepEqual(snapshot(f.navigation), [], '取消登录不执行原动作')
  assert.deepEqual(snapshot(f.toasts), [], '取消是用户选择，不弹失败提示')
})

test('列表页：带着提示卸载时收回提示，不留给下一个订阅者', async (t) => {
  const f = host(await artifact(t))
  const view = f.mount(listPath)
  await tick()
  void view.live.compose()
  await tick()
  assert.equal(view.state('prompt')?.action, 'publish-post')

  // 卸载：提示属于本页触发的动作，必须由本页收回；否则下一个订阅身份面的页面会把它画出来。
  view.close()
  assert.equal(f.identity.surface.getSnapshot().prompt, null, '卸载后身份面不残留本页的提示')
  assert.equal(f.identity.calls.cancelLogin, 1, '卸载只取消一次')

  // 卸载后身份面再变化，页面不再写底栏数据。
  const before = f.tabBarPatches.length
  f.identity.surface.ensureSession('reply')
  await tick()
  assert.equal(f.tabBarPatches.length, before, '卸载后不再同步底栏')
})

test('列表页：登录完成后提示已关闭，卸载不误伤已续跑的原动作', async (t) => {
  const f = host(await artifact(t))
  const view = f.mount(listPath)
  await tick()

  const opening = view.live.compose()
  await tick()
  assert.equal(view.state('prompt')?.action, 'publish-post')

  view.live.login()
  await opening
  assert.equal(view.state('prompt'), null, '登录完成后提示关闭')
  assert.deepEqual(snapshot(f.navigation), [`/${composePath}`], '登录成功后直接进入发帖页，不需要再点一次')

  // 关键约束：登录完成时 `settlePending()` 先清提示再广播，卸载看到的已是 `null`，
  // 因此 `dispose` 不得再调 `cancelLogin()`，否则会把已续跑的路径记成取消。
  view.close()
  assert.equal(f.identity.calls.cancelLogin, 0, '登录完成的卸载不取消登录')
  assert.equal(f.identity.surface.getSnapshot().prompt, null)
})
