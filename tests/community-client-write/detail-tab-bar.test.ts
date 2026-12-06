import type { TestContext } from 'node:test'
import type { CommunitySources } from '../../src/features/community-author/sources.ts'
import type { PostDetail, ReplyItem } from '../../src/features/community/contracts.ts'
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
 * 详情页的登录提示必须能改变原生底栏显隐，这一条只能从页面接线观察：
 * `BottomActionBar` 的 `covered` 只盖住页面内容，底栏本身由 `syncTabBar` 通过
 * `getCurrentPages()` 顶端页面的 `getTabBar` 改数据。因此夹具把真实详情页编译运行，
 * 只把「后端从哪来」换成合成端口，并用替身页面暴露 `getTabBar`。
 *
 * 替身刻意给出「当前页拥有底栏」的页面对象：真实路由表里详情页不是 tab 页
 * （见最后一个用例），那时 `syncTabBar` 解析不到底栏。先锁住页面接线本身，
 * 再锁住这条调用在真实路由下的效果边界，两者合起来才是完整证据。
 */

const detailPath = 'community/pages/detail'
const tabPagePath = tabPaths.community

const post: PostDetail = {
  postId: 'post-1',
  category: 'networkExperience',
  title: '标题',
  excerpt: '摘要',
  nickname: '成员',
  publishedAtMs: 90,
  replyCount: 1,
  topics: [],
  moreTopics: false,
  imageCount: 0,
  body: '正文',
  imageIds: [],
  revision: 1,
}
const replies: ReplyItem[] = [{ replyId: 'reply-1', nickname: '成员', body: '回复', publishedAtMs: 91, mine: true }]

/** 合成身份面：与 Hub 身份同形，`ensureSession` 把提示写进快照并广播。 */
function identityFixture() {
  let prompt: IdentityPrompt | null = null
  let session: IdentityState = { status: 'guest' }
  let access: IdentityCredential | null = null
  let pending: ((result: { status: 'cancelled' }) => void) | undefined
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const calls = { ensureSession: [] as IdentityAction[], login: 0, cancelLogin: 0 }

  function publish() {
    const snapshot: IdentitySnapshot = { session, prompt }
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  function settle(result: { status: 'cancelled' }) {
    const resolve = pending
    pending = undefined
    prompt = null
    resolve?.(result)
    publish()
  }

  const surface: IdentitySurface = {
    ensureSession(action) {
      calls.ensureSession.push(action)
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
    },
    cancelLogin() {
      calls.cancelLogin++
      if (pending) {
        settle({ status: 'cancelled' })
      }
    },
  }

  return {
    surface,
    calls,
    /** 模拟已登录：举报弹层需要在有会话时才能打开，页面级提示的收窄才有机会被看到。 */
    signIn() {
      access = { sessionToken: 'hub:1:member', expiresAtMs: Number.MAX_SAFE_INTEGER }
      session = { status: 'valid', identity: { nickname: '成员', canModerate: false } }
      publish()
    },
    /** 页面之外仍持有身份面时（例如其它入口）也能改变提示，用于验证卸载后不再同步底栏。 */
    publishPrompt(next: IdentityPrompt | null) {
      prompt = next
      publish()
    },
  }
}

/** 合成来源：真实 gate 与真实页面，只有读写端口是替身。 */
function sourcesFixture(identity: IdentitySurface): CommunitySources {
  return {
    identity,
    gate: createIdentityGate(identity),
    reads: {
      list: () => Promise.resolve({ items: [], nextCursor: null, asOfMs: 1 }),
      post: () => Promise.resolve(post),
      replies: () => Promise.resolve({ items: replies, nextCursor: null, asOfMs: 1 }),
    },
    author: {
      mine: () => Promise.resolve({ items: [], nextCursor: null, asOfMs: 1 }),
      myPost: () => Promise.reject(new Error('unused')),
      draftStatus: () => Promise.resolve({ post: null }),
    },
    // 本用例只看登录提示：写入句柄按页面契约存在但不参与断言。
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
    const directory = await mkdtemp(resolve('.tmp', 'precision-detail-tab-bar-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const result = await buildTestArtifact({ outDir: directory, configFile: resolve('tests/community-client-write/detail-tab-bar.config.ts') })
    return result.miniprogramRootPath
  })
}

function host(directory: string, options: { withTabBar: boolean }) {
  const identity = identityFixture()
  const sources = sourcesFixture(identity.surface)
  const tabBarPatches: Data[] = []
  // 替身页面：`syncTabBar` 只按顶端页面的 `route` 找底栏，找到才改数据。
  const currentPage = options.withTabBar
    ? {
        route: tabPagePath,
        getTabBar: (callback: (tabBar: { setData: (patch: Data) => void }) => void) => {
          callback({ setData: (patch: Data) => tabBarPatches.push(patch) })
        },
      }
    : { route: detailPath, getTabBar: undefined }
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
    __detailHost: { sources },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, windowHeight: 700, statusBarHeight: 20, screenHeight: 700 }),
      getMenuButtonBoundingClientRect: () => null,
      createSelectorQuery() {
        const query = { select: () => query, fields: () => query, exec: (callback: (value: unknown[]) => void) => callback([null]) }
        return query
      },
      getStorageSync: () => '',
      setStorageSync: () => {},
      showToast: () => {},
      navigateTo: () => {},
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

  return { mount, identity, sources, tabBarPatches }
}

const tick = () => setImmediate()
/** 底栏数据在 vm 域内生成，深比较前先转回本域形态。 */
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value))
async function until(read: () => unknown, limit = 40) {
  for (let index = 0; index < limit; index++) {
    const value = read()
    if (value) {
      return value
    }
    await tick()
  }
  throw new Error('等待页面状态超时')
}

test('详情页：登录提示出现时同步隐藏原生底栏，取消后恢复；卸载后不再同步', async (t) => {
  const f = host(await artifact(t), { withTabBar: true })
  const view = f.mount(detailPath, { postId: post.postId })
  t.after(view.close)
  await until(() => view.state('postStatus') === 'ready')
  assert.deepEqual(snapshot(f.tabBarPatches), [], '未出现覆盖层时不改底栏')

  // 点「写回复」：需要登录，gate 弹提示，提示上屏的同时底栏必须被盖住。
  const opening = view.live.openReply()
  await tick()
  assert.equal(view.state('prompt')?.action, 'reply')
  assert.deepEqual(snapshot(f.tabBarPatches), [{ selected: tabPagePath, covered: true }], '提示出现即以 covered 同步底栏')

  // 提示未处理前不重复同步：按钮此时已被覆盖层挡住，不应再次点击。
  assert.equal(f.tabBarPatches.length, 1)

  // 「稍后」：身份面收回提示，底栏恢复可点。
  view.live.cancelLogin()
  await tick()
  await opening
  assert.equal(view.state('prompt'), null)
  assert.deepEqual(snapshot(f.tabBarPatches.at(-1)), { selected: tabPagePath, covered: false }, '提示关闭后恢复底栏')

  // 卸载后身份面再变化，页面不得继续写底栏数据。
  const before = f.tabBarPatches.length
  view.close()
  f.identity.publishPrompt({ status: 'prompt', action: 'reply', description: '登录后继续' })
  await tick()
  assert.equal(f.tabBarPatches.length, before, '卸载后不再同步底栏')
})

test('详情页：取消登录后不执行原动作，也不残留覆盖状态', async (t) => {
  const f = host(await artifact(t), { withTabBar: true })
  const view = f.mount(detailPath, { postId: post.postId })
  t.after(view.close)
  await until(() => view.state('postStatus') === 'ready')

  const opening = view.live.openReply()
  await tick()
  assert.equal(view.state('prompt')?.action, 'reply', '需要登录时先弹提示')
  view.live.cancelLogin()
  await opening
  assert.equal(view.state('replyOpen'), false, '取消登录不得打开回复框')
  assert.equal(view.state('prompt'), null, '取消后不残留提示')
  assert.deepEqual(snapshot(f.tabBarPatches), [
    { selected: tabPagePath, covered: true },
    { selected: tabPagePath, covered: false },
  ])
})

test('真实路由表里详情页不是 tab 页：同一条底栏同步解析不到底栏，只影响拥有底栏的页面', async (t) => {
  const f = host(await artifact(t), { withTabBar: false })
  const view = f.mount(detailPath, { postId: post.postId })
  t.after(view.close)
  await until(() => view.state('postStatus') === 'ready')

  // 产品路由事实：底栏只属于 4 个 tab 页，社区详情在分包内。
  assert.equal(Object.values(tabPaths).includes(detailPath as never), false)
  void view.live.openReply()
  await tick()
  assert.equal(view.state('prompt')?.action, 'reply')
  assert.deepEqual(snapshot(f.tabBarPatches), [], '没有 getTabBar 的页面不会被写底栏数据')
  view.live.cancelLogin()
  await tick()
})

test('详情页：举报弹层自己渲染登录提示时，页面级提示让位，不把同一个提示叠两层', async (t) => {
  const f = host(await artifact(t), { withTabBar: true })
  f.identity.signIn()
  const view = f.mount(detailPath, { postId: post.postId })
  t.after(view.close)
  await until(() => view.state('postStatus') === 'ready')

  // 已登录打开举报弹层：`ReportPrompt` 负责它自己的登录提示。
  await view.live.openReport('post', post.postId)
  await tick()
  assert.deepEqual(snapshot(view.state('reportTarget')), { targetType: 'post', targetId: post.postId })
  assert.equal(view.state('pagePrompt'), null, '没有提示时页面级提示为空')

  // 弹层内部的举报登录提示出现：页面级提示必须让位，否则同一提示会被画两层。
  f.identity.publishPrompt({ status: 'prompt', action: 'report', description: '登录后继续' })
  await tick()
  assert.equal(view.state('prompt')?.action, 'report', '身份面仍有这条提示')
  assert.equal(view.state('pagePrompt'), null, '举报提示交给 ReportPrompt，页面级不再画')

  // 收窄只针对举报：其它社区动作的提示仍由页面级弹层呈现。
  f.identity.publishPrompt({ status: 'prompt', action: 'reply', description: '登录后继续' })
  await tick()
  assert.equal(view.state('pagePrompt')?.action, 'reply', '非举报动作的提示不受收窄影响')
})
