import type { TestContext } from 'node:test'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

const paths = {
  page: 'community/pages/topic',
  picker: 'features/community-hashtags/ComposeTopicPicker',
  card: 'features/community-hashtags/HubTopicPostCard',
  tags: 'features/community-hashtags/CommunityTopicTags',
}
const topic = { topicId: 'tag-a', name: '宽带', publicPostCount: 3 }
const tags = [{ topicId: 'tag-b', name: '路由' }, { topicId: topic.topicId, name: topic.name }]
const post = { postId: 'post-fixture', category: 'networkExperience', title: '标题', excerpt: '摘要', nickname: '用户', publishedAtMs: 90, replyCount: 2, topics: tags, remainingTopicCount: 1 }
const page = (items: unknown[] = [], nextCursor: string | null = null) => ({ topic, items, nextCursor, asOfMs: 100 })
const zero = { ...page(), topic: { ...topic, publicPostCount: 0 } }
const error = (code: string) => ({ code, message: 'fixture', details: null })
const member = 'aabbccdd-1234-4321-a123-000000000001'

type Data = Record<string, any>
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value))

async function artifact(t: TestContext, fixture = false) {
  if (!fixture && process.env.PS_TOPIC_WECHAT_DIST) {
    return resolve(process.env.PS_TOPIC_WECHAT_DIST)
  }
  // 固定装配场景验证默认闭锁，本机的 `.env.local` 会让产物变成联调装配，编译前先清空 VITE_*。
  return withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-topic-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const result = await buildTestArtifact({ outDir: directory, ...(fixture ? { configFile: resolve('tests/community-hashtags/topic-render.config.ts') } : {}) })
    return result.miniprogramRootPath
  })
}

function host(directory: string) {
  const navigation: string[] = []
  const toast: string[] = []
  const forbiddenCalls: string[] = []
  const cancellations: string[] = []
  const calls: { channel: string, request: HubHttpRequest, reply: (value: unknown, status?: number, extra?: Record<string, string>) => void }[] = []
  let currentReads = 0
  let controls: Data = {}
  let definition: Data | undefined
  function forbid(api: string): never {
    forbiddenCalls.push(api)
    return assert.fail(`未准入调用：${api}`)
  }
  const context = createContext({
    App: (options: Data) => options.onLaunch({}),
    Component: (options: Data) => definition = options,
    Behavior: (options: Data) => options,
    getCurrentPages: () => [],
    console,
    setTimeout,
    clearTimeout,
    __topicFixture: {
      expose: (value: Data) => controls = value,
      readSession() {
        currentReads++
      },
      forbidden: () => forbid('旧投稿/身份/上传'),
      cancel: (channel: string) => cancellations.push(channel),
      request(channel: string, request: HubHttpRequest) {
        const { promise, resolve } = Promise.withResolvers<HubHttpResponse>()
        calls.push({ channel, request, reply: (body, status = 200, extra) => resolve({ body, status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': 'fixture', ...extra } }) })
        return promise
      },
    },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, screenHeight: 700, windowHeight: 700, statusBarHeight: 20 }),
      getMenuButtonBoundingClientRect: () => null,
      getStorageSync: (key: string) => key === 'precision-speed:speed-unit:v1' ? '' : forbid(`storage:${key}`),
      request: () => forbid('request'),
      login: () => forbid('login'),
      uploadFile: () => forbid('uploadFile'),
      get cloud() { return forbid('cloud') },
      navigateTo: ({ url }: { url: string }) => navigation.push(url),
      switchTab: ({ url }: { url: string }) => navigation.push(url),
      showToast: ({ title }: { title: string }) => toast.push(title),
    },
  })
  const read = (file: string) => readFileSync(join(directory, file), 'utf8')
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
  function mount(path: string, properties: Data, options?: Data) {
    definition = undefined
    load(join(directory, `${path}.js`))
    assert.ok(definition)
    const component: Data = definition
    const emitted: [string, unknown][] = []
    const instance = {
      ...component.methods,
      properties,
      data: { ...component.data, ...properties },
      triggerEvent: (name: string, detail: unknown) => emitted.push([name, detail]),
      setData(patch: Data, callback?: () => void) {
        for (const [path, value] of Object.entries(patch)) {
          const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.')
          const last = keys.pop()!
          const target = keys.reduce((data, key) => data[key] ??= {}, this.data)
          target[last] = value
        }
        callback?.()
      },
    }
    component.lifetimes.created?.call(instance)
    component.lifetimes.attached.call(instance)
    if (options) {
      component.onLoad.call(instance, options)
      component.onShow.call(instance)
    }
    const wxml = read(`${path}.wxml`)
    return {
      data: instance.data,
      instance,
      emitted,
      wxml,
      tap(label: string, type = 'tap', detail = {}) {
        const tag = wxml.match(new RegExp(`<[^>]+data-wi-${type}="[^"]+"[^>]*>[^<]*${label}`))?.[0]
          ?? wxml.split('><').find(tag => tag.includes(label) && tag.includes(`data-wi-${type}=`))
        const wi = tag?.match(new RegExp(`data-wi-${type}="([^"]+)"`))?.[1]
        assert.ok(wi, `${path}: ${label}`)
        const wd = tag?.includes(`data-wd-${type}="1"`) ? 1 : undefined
        instance.__weapp_vite_inline({ type, detail, currentTarget: { dataset: { wi, wd } } })
      },
      close: () => {
        component.onUnload?.call(instance)
        component.lifetimes.detached?.call(instance)
      },
    }
  }
  load(join(directory, 'app.js'))
  return { calls, mount, navigation, toast, cancellations, controls, forbiddenCalls, currentReads: () => currentReads }
}

const tick = () => setImmediate()
const debounce = () => new Promise(resolve => setTimeout(resolve, 210))
const pickerProps = { initialQuery: '', focusSearch: true, bottomInset: 0, topInset: 0 }

test('真实编译默认闭锁：聚合和选择器走手动重试，不触发宿主请求、登录或旧云', async (t) => {
  const f = host(await artifact(t))
  const topicView = f.mount(paths.page, {}, { topicId: topic.topicId, name: '伪造名称' })
  t.after(topicView.close)
  await tick()
  assert.equal(topicView.data.feed.status, 'first-error')
  assert.equal(topicView.data.feed.topic, null)
  assert.equal(topicView.data.countLabel, '暂时无法获取帖子数')
  topicView.tap('action="重新加载"', 'action')
  await tick()
  assert.equal(topicView.data.feed.status, 'first-error')
  const picker = f.mount(paths.picker, pickerProps)
  t.after(picker.close)
  await debounce()
  assert.equal(picker.data.failed, true)
  assert.equal(picker.data.emptyRecent, false)
  picker.tap('重试搜索')
  await tick()
  assert.equal(picker.data.failed, true)
  assert.deepEqual(picker.emitted, [])
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.forbiddenCalls, [])
})

test('创建话题入口不随每次输入重建：名称合法即可见，同名回包才让位给已有话题', async (t) => {
  const f = host(await artifact(t, true))
  const picker = f.mount(paths.picker, pickerProps)
  t.after(picker.close)
  await debounce()
  f.calls[0].reply({ items: [], asOfMs: 101 })
  await tick()
  const live = picker.instance.__wevu.proxy

  // 逐字输入：候选名只来自本地校验，必须立刻跟随当前输入，不等待 180ms 防抖与回包。
  for (const value of ['路由', '路由器']) {
    live.setQuery(value)
    assert.equal(live.candidate.value, value, `${value} 的候选名应立即跟随当前输入`)
    assert.equal(live.mayCreate.value, true, `${value} 输入后候选入口应立刻可用`)
    // 未回包时不能渲染「暂无同名话题」：pending 为真（结果属于旧查询）或尚未发起搜索。
    const state = live.state.value
    assert.ok(live.pending.value || state.status !== 'ready', `${value} 未回包时不得用旧结果下结论`)
  }

  // 回包前点击创建：直接用当前输入建话题，不被旧的 ready 状态拒绝。
  picker.tap('创建 #')
  const [, created] = picker.emitted.at(-1)!
  assert.deepEqual(snapshot(created), { name: '路由器', hubTopicSource: { appBase: 'https://fixture.invalid/api/v1/apps/topic-app', environment: 'fixture' } })
})

test('实际 SFC 接同仓合成端口：分页、零帖、404、503、匿名及预填/草稿边界', async (t) => {
  const f = host(await artifact(t, true))
  const picker = f.mount(paths.picker, pickerProps)
  t.after(picker.close)
  await debounce()
  assert.equal(f.currentReads(), 0)
  assert.equal(f.calls[0].channel, 'anonymous')
  assert.equal(f.calls[0].request.url, 'https://fixture.invalid/api/v1/apps/topic-app/precision-speed/community/topics?limit=20')
  assert.deepEqual(snapshot(f.calls[0].request.headers), { 'Cache-Control': 'no-store' })
  f.calls[0].reply(error('service_unavailable'), 503)
  await tick()
  assert.equal(picker.data.failed, true)
  assert.equal(picker.data.emptyRecent, false)
  picker.tap('重试搜索')
  f.calls[1].reply({ items: [], asOfMs: 101 })
  await tick()
  assert.equal(picker.data.emptyRecent, true)
  picker.tap('topic-search__input', 'input', { value: topic.name })
  await debounce()
  assert.match(f.calls[2].request.url, /query=%E5%AE%BD%E5%B8%A6&limit=20$/)
  f.calls[2].reply({ items: [topic], asOfMs: 102, exactTopicId: topic.topicId })
  await tick()
  picker.tap('使用 #')
  const selection = { topicId: topic.topicId, name: topic.name, hubTopicSource: { appBase: 'https://fixture.invalid/api/v1/apps/topic-app', environment: 'fixture' } }
  assert.deepEqual(snapshot(picker.emitted), [['select', selection]])
  assert.equal(f.currentReads(), 0)
  const draft = await f.controls.checkDraft(selection, false)
  assert.equal(draft.body, '原来的本机草稿内容')
  assert.equal(draft.message, '')
  // Hub 话题直接成为投稿项：已登记用 ID，本机新候选只用名称，顺序按主次排列。
  assert.deepEqual(snapshot(draft.submitted), [{ topicId: 'tag-a' }, { name: '旧选择' }])
  assert.deepEqual(snapshot(draft.topics[0].hubTopicSource), selection.hubTopicSource)
  const topicView = f.mount(paths.page, {}, { topicId: topic.topicId, name: '伪造名称' })
  t.after(topicView.close)
  assert.equal(f.calls[3].channel, 'guest')
  f.calls[3].reply(page([post], 'first'))
  await tick()
  assert.equal(topicView.data.title, '#宽带')
  assert.equal(topicView.data.countLabel, '3 篇公开帖子')
  assert.deepEqual(snapshot(topicView.data.feed.items), [post])
  topicView.tap('hub-topic-post-card', 'open', 'post-fixture')
  await tick()
  assert.deepEqual(f.toast, ['帖子详情暂不可用。'])
  assert.deepEqual(f.navigation, [])
  topicView.tap('hub-topic-post-card', 'open', 'not-in-page')
  await tick()
  assert.deepEqual(f.toast, ['帖子详情暂不可用。'])
  const card = f.mount(paths.card, { post: topicView.data.feed.items[0] })
  t.after(card.close)
  assert.match(card.wxml, /remaining-topic-count="\{\{post.remainingTopicCount\}\}"/)
  assert.doesNotMatch(card.wxml, /image|cover|more-topics/)
  const tagView = f.mount(paths.tags, { topics: tags, remainingTopicCount: 1 })
  t.after(tagView.close)
  await tick()
  assert.equal(tagView.data.overflowLabel, '还有 1 个话题')
  topicView.tap('加载更多')
  assert.match(f.calls[4].request.url, /cursor=first$/)
  f.calls[4].reply(page([], 'second'))
  await tick()
  assert.equal(topicView.data.feed.hasMore, true)
  topicView.tap('加载更多')
  assert.match(f.calls[5].request.url, /cursor=second$/)
  f.calls[5].reply(error('cursor_invalid'), 422)
  await tick()
  assert.doesNotMatch(f.calls[6].request.url, /cursor/)
  f.calls[6].reply(zero)
  await tick()
  assert.equal(topicView.data.countLabel, '0 篇公开帖子')
  assert.equal(topicView.data.feed.status, 'ready')
  // 发帖入口现在是需要登录的动作：这个夹具只装配话题端口、没有身份面，
  // 所以两次点击都停在登录校验上，既不跳转也不发预填请求。预填本身由控制端口单独验证。
  topicView.tap('发帖')
  await tick()
  assert.deepEqual(f.toast, ['帖子详情暂不可用。', '暂时无法核验登录状态，请稍后重试。'])
  assert.deepEqual(f.navigation, [])
  f.controls.permitPrefill()
  topicView.tap('发帖')
  await tick()
  assert.equal(f.toast.at(-1), '暂时无法核验登录状态，请稍后重试。')
  assert.deepEqual(f.navigation, [])
  assert.equal(f.calls.length, 7)
  const prefill = f.controls.resolveTopicComposePrefill({ topicId: 'tag-a', name: '伪造名字' })
  assert.match(f.calls[7].request.url, /topics\/tag-a\/posts\?limit=1$/)
  f.calls[7].reply(zero)
  assert.deepEqual(snapshot(await prefill), selection)
  const prefilled = await f.controls.checkDraft(selection, true)
  assert.equal(prefilled.message, '')
  // 预填把话题放在首位，随后按主次调整时旧选择回到前面。
  assert.deepEqual(snapshot(prefilled.submitted), [{ name: '旧选择' }, { topicId: 'tag-a' }])
  topicView.tap('community-page__scroll', 'refresherrefresh')
  f.calls[8].reply(error('service_unavailable'), 503)
  await tick()
  assert.equal(topicView.data.feed.status, 'first-error')
  assert.notEqual(topicView.data.feed.status, 'ready')
  topicView.tap('action="重新加载"', 'action')
  f.calls[9].reply(error('not_found'), 404)
  await tick()
  assert.equal(topicView.data.feed.status, 'missing')
  assert.equal(topicView.data.feed.topic, null)
  topicView.tap('返回社区', 'action')
  await tick()
  assert.equal(f.navigation.at(-1), '/pages/community/index')
  assert.deepEqual(f.forbiddenCalls, [])
})

test('实际入口切换时立即清旧数据；坏/过期会话不降游客，换部署取消旧搜索与游标', async (t) => {
  const f = host(await artifact(t, true))
  f.controls.change({ kind: 'member', generation: 2, userId: member })
  const topicView = f.mount(paths.page, {}, { topicId: topic.topicId })
  t.after(topicView.close)
  f.calls[0].reply(page([{ ...post, mine: true }], 'member-next'))
  await tick()
  assert.equal(topicView.data.feed.items[0].mine, true)
  topicView.tap('加载更多')
  f.calls[1].reply(error('unauthorized'), 401, { 'www-authenticate': 'Bearer' })
  await tick()
  assert.equal(topicView.data.feed.status, 'first-error')
  assert.deepEqual(snapshot(topicView.data.feed.items), [])
  assert.equal(topicView.data.feed.hasMore, false)
  topicView.tap('action="重新加载"', 'action')
  await tick()
  assert.equal(f.calls.length, 2)
  const picker = f.mount(paths.picker, pickerProps)
  t.after(picker.close)
  await debounce()
  assert.equal(f.calls[2].channel, 'anonymous')
  f.controls.bind('new-app', true)
  assert.equal(f.cancellations.at(-1), 'anonymous')
  f.calls[2].reply({ items: [topic], asOfMs: 103 })
  await tick()
  assert.equal(picker.data.failed, true)
  assert.deepEqual(snapshot(picker.data.resultRows), [])
  assert.deepEqual(snapshot(topicView.data.feed.items), [])
  topicView.tap('action="重新加载"', 'action')
  await tick()
  assert.equal(f.calls.length, 3)
  f.controls.permitPrefill()
  await assert.rejects(f.controls.resolveTopicComposePrefill({ topicId: 'tag-a' }), /暂时无法打开发帖页/)
  assert.equal(f.calls.length, 3)
  picker.tap('重试搜索')
  assert.match(f.calls[3].request.url, /\/apps\/new-app\/precision-speed/)
  f.calls[3].reply({ items: [topic], asOfMs: 104 })
  await tick()
  assert.notEqual(picker.data.failed, true)
  picker.tap('topic-search__input', 'input', { value: '新话题' })
  await debounce()
  f.calls[4].reply({ items: [], asOfMs: 105 })
  await tick()
  picker.tap('创建 #')
  const [, candidate] = picker.emitted.at(-1)!
  assert.deepEqual(snapshot(candidate), { name: '新话题', hubTopicSource: { appBase: 'https://fixture.invalid/api/v1/apps/new-app', environment: 'fixture' } })
  const candidateDraft = await f.controls.checkDraft(candidate, false)
  assert.equal(candidateDraft.message, '')
  assert.deepEqual(snapshot(candidateDraft.submitted), [{ name: '新话题' }, { name: '旧选择' }])
  picker.tap('topic-search__input', 'input', { value: '另一个话题' })
  await debounce()
  picker.tap('action-overlay', 'close')
  assert.equal(f.cancellations.at(-1), 'anonymous')
  f.calls[5].reply({ items: [topic], asOfMs: 106 })
  await tick()
  assert.deepEqual(picker.emitted.at(-1), ['close', undefined])
  assert.deepEqual(snapshot(picker.data.resultRows), [])
  assert.deepEqual(f.forbiddenCalls, [])
})
