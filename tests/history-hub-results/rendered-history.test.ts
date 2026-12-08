import type { TestContext } from 'node:test'
import type { OwnPrivateResult } from '../../src/features/history/hub-results-contract.ts'
import type { HistoryOwnResultView } from '../../src/features/history/publication.ts'
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { buildTestArtifact } from 'weapp-vite/test'
import { publicationStateLabels } from '../../src/features/history/format.ts'
import { PUBLICATION_WINDOW_MS, readPrivateResult } from '../../src/features/history/hub-results-contract.ts'
import { publicationActions } from '../../src/features/history/publication.ts'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

// 编译真实历史页入口，只在测试配置里注入合成绑定；固定发行装配保持闭锁。
const paths = { list: 'history/pages/index', detail: 'history/pages/detail' }
// 公开窗与撤回审阅的截止都按 `Date.now()` 判定（`detail.vue` 传 `now: Date.now()`，
// `publication.ts` 的 `consume`/`publicationActions` 用同一时刻）。夹具若写死绝对时刻，
// 窗口到期后这组用例会凭空失败，所以锚定在相对真实时刻：1 小时前完成，仍在窗口内。
// `summary.completedAtMs` 与 `expiresAtMs` 的等式不能动，客户端回包校验要求
// `expiresAtMs === completedAtMs + PUBLICATION_WINDOW_MS`（`hub-results-contract.ts`）。
const COMPLETED_AT = Date.now() - 60 * 60 * 1000
const NOW = Date.now()
const RESULT_ID = 'd0000000-0000-4000-8000-000000000003'
const ACTION_KEY = 'd0000000-0000-4000-8000-000000000002'
const SECOND_RESULT_ID = 'd0000000-0000-4000-8000-000000000005'
const PUBLICATION_ID = 'e0000000-0000-4000-8000-000000000001'
const WINDOW = 168 * 60 * 60 * 1000

type Data = Record<string, any>
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value))

function summary(overrides: Data = {}) {
  return { nodeId: 'fixture-site-a', methodId: 'fixture-method-a', completedAtMs: COMPLETED_AT, downloadBps: 10000000, uploadBps: 4000000, latencyMs: 28, ...overrides }
}

function privateResult(resultId = RESULT_ID, overrides: Data = {}) {
  return {
    resultId,
    roundId: 'd0000000-0000-4000-8000-000000000001',
    resultRevision: 'fixture-result-rev-3',
    summary: summary(),
    savedAtMs: COMPLETED_AT + 500,
    retainedUntilMs: COMPLETED_AT + 1209600000,
    publication: { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null },
    comparisonKey: 'fixture-comparison-key',
    ...overrides,
  }
}

function page(items: unknown[], nextCursor: string | null = null) {
  return { items, nextCursor, asOfMs: NOW }
}

function publishedResult(completedAtMs = COMPLETED_AT) {
  return privateResult(RESULT_ID, {
    summary: summary({ completedAtMs }),
    publication: { state: 'published', publicationId: PUBLICATION_ID, publicationRevision: 'fixture-publication-rev-9', expiresAtMs: completedAtMs + WINDOW },
  })
}

function publicationPreview(overrides: Data = {}) {
  return {
    resultId: RESULT_ID,
    publicationRevision: 'fixture-publication-rev-9',
    state: 'notPublished',
    // 真实 Hub 对从未公开过的成绩只给 eligible，公开项为空。
    publicItem: null,
    eligible: true,
    expiresAtMs: COMPLETED_AT + WINDOW,
    ...overrides,
  }
}

function localRecord() {
  return {
    id: 'local-v1-fixture-1',
    source: 'v1-local',
    nodeId: 'fixture-site-a',
    nodeLabel: '合成节点',
    networkType: 'wifi',
    completedAt: COMPLETED_AT,
    latencyMs: 28,
    downloadMbps: 10,
    uploadMbps: 4,
  }
}

async function artifact(t: TestContext, fixture = false) {
  if (!fixture && process.env.PS_HISTORY_WECHAT_DIST) {
    return resolve(process.env.PS_HISTORY_WECHAT_DIST)
  }
  // 固定装配场景验证默认闭锁，本机的 `.env.local` 会让产物变成联调装配，编译前先清空 VITE_*。
  return withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-history-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const result = await buildTestArtifact({ outDir: directory, ...(fixture ? { configFile: resolve('tests/history-hub-results/history-render.config.ts') } : {}) })
    return result.miniprogramRootPath
  })
}

interface Call {
  readonly channel: string
  readonly request: Data
  reply: (body: unknown, status?: number, headers?: Record<string, string>) => void
}

function host(directory: string, options: { readonly history?: unknown[] } = {}) {
  const navigation: string[] = []
  const toast: string[] = []
  const forbiddenCalls: string[] = []
  const cancellations: string[] = []
  const calls: Call[] = []
  const storage = new Map<string, unknown>([['precision-speed:speed-history:v1', options.history ?? [localRecord()]]])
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
    Page: (options: Data) => definition = options,
    Behavior: (options: Data) => options,
    getCurrentPages: () => [],
    console,
    setTimeout,
    clearTimeout,
    Date,
    __historyFixture: {
      expose: (value: Data) => controls = value,
      readSession() {
        currentReads++
      },
      forbidden: () => forbid('stale-scope-request'),
      cancel: (channel: string) => cancellations.push(channel),
      request(channel: string, request: Data) {
        const { promise, resolve: done } = Promise.withResolvers<HubHttpResponse>()
        calls.push({
          channel,
          request,
          reply: (body, status = 200, extra) => done({
            body,
            status,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': 'fixture', ...extra },
          }),
        })
        return promise
      },
    },
    wx: {
      getWindowInfo: () => ({ windowWidth: 375, screenHeight: 700, windowHeight: 700, statusBarHeight: 20 }),
      getMenuButtonBoundingClientRect: () => null,
      getStorageSync: (key: string) => storage.get(key) ?? '',
      setStorageSync: (key: string, value: unknown) => storage.set(key, snapshot(value)),
      request: () => forbid('request'),
      login: () => forbid('login'),
      uploadFile: () => forbid('uploadFile'),
      get cloud() { return forbid('cloud') },
      navigateTo: ({ url }: { url: string }) => navigation.push(url),
      switchTab: ({ url }: { url: string }) => navigation.push(url),
      redirectTo: ({ url }: { url: string }) => navigation.push(url),
      reLaunch: ({ url }: { url: string }) => navigation.push(url),
      navigateBack: () => navigation.push('back'),
      showToast: ({ title }: { title: string }) => toast.push(title),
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
  function mount(path: string, properties: Data, options?: Data) {
    const file = join(directory, `${path}.js`)
    definition = undefined
    load(file)
    const component: Data | undefined = definition ?? definitions.get(file)
    assert.ok(component)
    definitions.set(file, component)
    const emitted: [string, unknown][] = []
    const instance = {
      ...component.methods,
      properties,
      data: { ...component.data, ...properties },
      triggerEvent: (name: string, detail: unknown) => emitted.push([name, detail]),
      // 微信 setData 返回 Promise；返回 undefined 会让 wevu 的提交计数悬空，后续刷新不再落盘。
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
    if (options) {
      component.onLoad.call(instance, options)
    }
    component.onShow.call(instance)
    const wxml = readFileSync(join(directory, `${path}.wxml`), 'utf8')
    // 页面真实反应式状态在 wevu setupState 里；宿主 setData 快照只是编译产物的一帧终态。
    function state(name: string): any {
      const holder = instance.__wevu?.setupState?.[name]
      const value = holder && typeof holder === 'object' && 'value' in holder ? holder.value : holder
      return value
    }
    return {
      data: instance.data,
      state,
      emitted,
      wxml,
      tap(label: string, type = 'tap', detail: unknown = {}) {
        const tag = wxml.split('><').find(item => item.includes(label) && item.includes(`data-wi-${type}=`))
        const wi = tag?.match(new RegExp(`data-wi-${type}="([^"]+)"`))?.[1]
        assert.ok(wi, `${path}: ${label}`)
        instance.__weapp_vite_inline({ type, detail, currentTarget: { dataset: { wi } } })
      },
      close: () => {
        component.onUnload?.call(instance)
        component.lifetimes.detached?.call(instance)
      },
    }
  }
  load(join(directory, 'app.js'))
  return { calls, mount, navigation, toast, storage, controls, forbiddenCalls, cancellations, currentReads: () => currentReads }
}

const tick = () => setImmediate()

test('真实编译默认闭锁：历史页显示远端暂不可用，本机历史照常可用且零远端请求', async (t) => {
  const f = host(await artifact(t))
  const list = f.mount(paths.list, {})
  t.after(list.close)
  await tick()
  assert.equal(f.calls.length, 0)
  assert.match(list.wxml, /远端本人成绩/)
  assert.equal(list.state('remoteStatus'), 'unavailable')
  assert.equal(snapshot(list.state('rows')).length, 1)

  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  await tick()
  assert.equal(f.calls.length, 0)
  assert.equal(detail.state('remoteStatus'), 'unavailable')
  assert.equal(detail.state('remoteLabel'), '远端暂不可用')

  const local = f.mount(paths.detail, {}, { id: localRecord().id })
  t.after(local.close)
  await tick()
  assert.equal(f.calls.length, 0)
  assert.equal(local.state('mode'), 'local')
  local.tap('删除本机记录')
  local.tap('history-publication-sheet', 'confirm')
  await tick()
  assert.deepEqual(f.storage.get('precision-speed:speed-history:v1'), [])
  assert.equal(local.state('localDeleted'), true)
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.forbiddenCalls, [])
})

test('实际 SFC 接合成端口：分页、保留旧列表的刷新失败、换号清空与详情 404 分开', async (t) => {
  const f = host(await artifact(t, true))
  const list = f.mount(paths.list, {})
  t.after(list.close)
  await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].channel, 'results')
  assert.equal(f.calls[0].request.method, 'GET')
  assert.equal(f.calls[0].request.path, 'https://fixture.invalid/api/v1/apps/ps-a/precision-speed/me/results')
  assert.deepEqual(snapshot(f.calls[0].request.query), [['limit', '20']])
  assert.equal(f.calls[0].request.headers['Cache-Control'], 'no-store')
  f.calls[0].reply(page([privateResult(), privateResult(SECOND_RESULT_ID)], 'cursor-one'))
  await tick()
  assert.equal(list.state('remoteStatus'), 'ready')
  assert.equal(snapshot(list.state('remoteRows')).length, 2)
  assert.equal(list.state('remoteNextCursor'), 'cursor-one')

  list.tap('加载更早的远端成绩')
  assert.deepEqual(snapshot(f.calls[1].request.query), [['limit', '20'], ['cursor', 'cursor-one']])
  f.calls[1].reply({ code: 'service_unavailable', message: 'fixture', details: null }, 503)
  await tick()
  assert.equal(snapshot(list.state('remoteRows')).length, 2)
  assert.match(String(list.state('remoteFeedback')), /暂时未能加载更早/)

  f.controls.switchAccount('aabbccdd-1234-4321-a123-000000000009')
  await tick()
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].request.path.endsWith('/me/results'), true)
  assert.equal(f.calls[2].request.query.length, 1)
  assert.deepEqual(snapshot(list.state('remoteRows')), [])
  f.calls[2].reply(page([privateResult(SECOND_RESULT_ID)]))
  await tick()
  assert.deepEqual(snapshot(list.state('remoteRows')).map((row: Data) => row.resultId), [SECOND_RESULT_ID])

  const missing = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(missing.close)
  assert.equal(f.calls[3].request.path, `https://fixture.invalid/api/v1/apps/ps-a/precision-speed/me/results/${RESULT_ID}`)
  f.calls[3].reply({ code: 'not_found', message: 'fixture', details: null }, 404)
  await tick()
  assert.equal(missing.state('remoteStatus'), 'not-found')
  assert.match(String(missing.state('remoteNote')), /当前账号下未查到这条成绩/)
  assert.deepEqual(f.forbiddenCalls, [])
})

test('详情两段确认：预览上榜带期望公开版本，撤回带期望公开版本，失败保留原状态', async (t) => {
  const f = host(await artifact(t, true))
  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  f.calls[0].reply(privateResult())
  await tick()
  assert.equal(detail.state('remoteStatus'), 'ready')
  assert.equal(detail.state('remoteLabel'), '未上榜')

  detail.tap('预览并上榜')
  assert.match(f.calls[1].request.path, /\/publication-preview$/)
  f.calls[1].reply(publicationPreview())
  await tick()
  assert.equal(detail.state('sheet'), 'publish')
  assert.equal(detail.state('sheetPreview')?.publicItem, undefined)
  assert.equal(detail.state('sheetPreview')?.downloadBps, 10000000)
  detail.tap('history-publication-sheet', 'confirm')
  assert.equal(f.calls[2].request.method, 'PUT')
  assert.deepEqual(snapshot(f.calls[2].request.body), { expectedPublicationRevision: 'fixture-publication-rev-9' })
  assert.equal(f.calls[2].request.headers['Idempotency-Key'], ACTION_KEY)
  f.calls[2].reply({
    action: 'publish',
    key: ACTION_KEY,
    outcome: 'applied',
    appliedAtMs: NOW,
    result: { resultId: RESULT_ID, publicationRevision: 'fixture-publication-rev-10', state: 'published', expiresAtMs: COMPLETED_AT + WINDOW },
  })
  await tick()
  assert.equal(f.calls[3].request.path.endsWith(`/me/results/${RESULT_ID}`), true)
  f.calls[3].reply(publishedResult())
  await tick()
  assert.equal(detail.state('remoteLabel'), '已上榜')

  detail.tap('撤回上榜成绩')
  f.calls[4].reply(publicationPreview({ state: 'published', eligible: false, publicItem: null }))
  await tick()
  assert.equal(detail.state('sheet'), 'withdraw')
  detail.tap('history-publication-sheet', 'confirm')
  assert.equal(f.calls[5].request.method, 'DELETE')
  assert.equal(f.calls[5].request.headers['X-Expected-Publication-Revision'], 'fixture-publication-rev-9')
  f.calls[5].reply({ code: 'service_unavailable', message: 'fixture', details: null }, 503)
  await tick()
  assert.equal(detail.state('pending')?.action, 'unpublish')
  assert.match(String(detail.state('feedback')), /待核对/)

  // 每一次动作都换新键；核对必须沿原动作自己的键，不能复用上一枚。
  const unpublishKey = String(f.calls[5].request.headers['Idempotency-Key'])
  assert.notEqual(unpublishKey, ACTION_KEY)
  detail.tap('核对上次操作')
  detail.tap('history-publication-sheet', 'confirm')
  assert.match(String(f.calls[6].request.path), new RegExp(`/receipts/unpublish/${unpublishKey}$`))
  f.calls[6].reply({ action: 'unpublish', key: unpublishKey, outcome: 'unresolved' })
  await tick()
  assert.equal(detail.state('pending')?.action, 'unpublish')
  assert.deepEqual(f.forbiddenCalls, [])
})

test('删除远端与本机独立：删除须确认并带私存版本，本机历史不被连带改动', async (t) => {
  const f = host(await artifact(t, true))
  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  f.calls[0].reply(privateResult())
  await tick()
  detail.tap('删除远端成绩')
  assert.match(f.calls[1].request.path, new RegExp(`/me/results/${RESULT_ID}$`))
  f.calls[1].reply(privateResult())
  await tick()
  assert.equal(detail.state('sheet'), 'delete-remote')
  detail.tap('history-publication-sheet', 'confirm')
  assert.equal(f.calls[2].request.method, 'DELETE')
  assert.equal(f.calls[2].request.headers['X-Expected-Result-Revision'], 'fixture-result-rev-3')
  f.calls[2].reply({ action: 'delete', key: ACTION_KEY, outcome: 'applied', appliedAtMs: NOW, result: { resultId: RESULT_ID } })
  await tick()
  assert.equal(detail.state('remoteStatus'), 'deleted')
  assert.equal((f.storage.get('precision-speed:speed-history:v1') as unknown[]).length, 1)
  assert.deepEqual(f.forbiddenCalls, [])
})

test('认领只在双证作用域出现，预览与确认分开且不自动上榜', async (t) => {
  const f = host(await artifact(t, true))
  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  f.calls[0].reply(privateResult())
  await tick()
  assert.equal(detail.state('remote')?.claimable, false)

  f.controls.allowClaim()
  await tick()
  f.calls[1].reply(privateResult())
  await tick()
  assert.equal(detail.state('remote')?.claimable, true)
  assert.match(detail.wxml, /认领到当前账号/)

  detail.tap('认领到当前账号')
  assert.equal(f.calls[2].request.method, 'POST')
  f.calls[2].reply({
    claimToken: 'fixture-claim-token-1',
    expiresAtMs: Date.now() + 60000,
    resultId: RESULT_ID,
    resultRevision: 'fixture-result-rev-3',
    summary: summary(),
    retainedUntilMs: COMPLETED_AT + 1209600000,
  }, 201)
  await tick()
  assert.equal(detail.state('sheet'), 'claim')
  assert.equal(f.calls.length, 3)
  detail.tap('history-publication-sheet', 'confirm')
  assert.equal(f.calls[3].request.method, 'PUT')
  assert.deepEqual(snapshot(f.calls[3].request.body), { claimToken: 'fixture-claim-token-1' })
  // 动作键来自固定夹具的轮换键池，预览消耗过一枚后不再等于 ACTION_KEY，故从请求头取实际值。
  f.calls[3].reply({
    action: 'claim',
    key: String(f.calls[3].request.headers['Idempotency-Key']),
    outcome: 'applied',
    appliedAtMs: NOW,
    result: { resultId: RESULT_ID, resultRevision: 'fixture-result-rev-claimed', retainedUntilMs: COMPLETED_AT + 1209600000, comparisonKey: 'fixture-comparison-key' },
  })
  await tick()
  assert.equal(f.calls[4].request.method, 'GET')
  f.calls[4].reply(privateResult())
  await tick()
  assert.equal(detail.state('remoteLabel'), '未上榜')
  assert.deepEqual(f.forbiddenCalls, [])
})

test('公开状态待核对：未决动作显示「待核对」，核对后删除须先核对原动作再带版本确认', async (t) => {
  const f = host(await artifact(t, true))
  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  f.calls[0].reply(publishedResult())
  await tick()
  assert.equal(detail.state('remoteLabel'), '已上榜')
  assert.match(detail.wxml, /排行公开状态/)

  detail.tap('撤回上榜成绩')
  f.calls[1].reply(publicationPreview({ state: 'published', eligible: false, publicItem: null }))
  await tick()
  detail.tap('history-publication-sheet', 'confirm')
  f.calls[2].reply({ code: 'service_unavailable', message: 'fixture', details: null }, 503)
  await tick()
  // 未决不等于未提交：状态只显示待核对，并保留原动作键用于核对。
  assert.equal(detail.state('pending')?.action, 'unpublish')
  assert.equal(detail.state('remoteLabel'), '待核对')
  assert.equal(detail.state('remoteNote'), '上次公开操作的结果待核对。')
  assert.equal(detail.state('pendingCheck'), true)
  assert.match(detail.wxml, /核对后删除/)
  assert.match(detail.wxml, /重试查询/)
  // 待核对时不开放撤回或发布：写动作只由核对结果解锁。
  assert.equal(detail.state('actions').withdraw, false)
  assert.equal(detail.state('actions').publish, false)

  detail.tap('核对后删除')
  assert.equal(detail.state('sheet'), 'check-delete')
  detail.tap('history-publication-sheet', 'confirm')
  const unpublishKey = String(f.calls[2].request.headers['Idempotency-Key'])
  assert.match(String(f.calls[3].request.path), new RegExp(`/receipts/unpublish/${unpublishKey}$`))
  f.calls[3].reply({ action: 'unpublish', key: unpublishKey, outcome: 'applied', appliedAtMs: NOW })
  await tick()
  // 核对生效后先重读当前公开状态，再进入删除确认。
  assert.equal(f.calls[4].request.path.endsWith(`/me/results/${RESULT_ID}`), true)
  f.calls[4].reply(privateResult())
  await tick()
  assert.equal(f.calls[5].request.path.endsWith(`/me/results/${RESULT_ID}`), true)
  f.calls[5].reply(privateResult())
  await tick()
  assert.equal(detail.state('sheet'), 'delete-remote')
  detail.tap('history-publication-sheet', 'confirm')
  assert.equal(f.calls[6].request.method, 'DELETE')
  assert.equal(f.calls[6].request.headers['X-Expected-Result-Revision'], 'fixture-result-rev-3')
  f.calls[6].reply({ action: 'delete', key: String(f.calls[6].request.headers['Idempotency-Key']), outcome: 'applied', appliedAtMs: NOW, result: { resultId: RESULT_ID } })
  await tick()
  assert.equal(detail.state('remoteStatus'), 'deleted')
  assert.equal((f.storage.get('precision-speed:speed-history:v1') as unknown[]).length, 1)
  assert.deepEqual(f.forbiddenCalls, [])
})

// 窗口语义本身必须正确：夹具改锚在相对时刻，不等于放宽断言。这条用例直接断言纯函数，
// 两侧覆盖「完成后 1 小时内」与「完成后 169 小时」，不依赖任何绝对时刻。
// 断言对应到页面上：`publicationActions(...).publish` 决定是否渲染「预览并上榜」，
// `publicationStateLabels[publication.state]` 就是 `remoteLabel`（`detail.vue`）。
test('公开窗按真实时间判定：完成后 1 小时内开放预览上榜，169 小时后按过期态不再开放', () => {
  const now = Date.now()
  const hour = 60 * 60 * 1000
  const view = (record: OwnPrivateResult, claimable = false): HistoryOwnResultView => ({
    resultId: record.resultId,
    resultRevision: record.resultRevision,
    summary: record.summary,
    completedAtMs: record.summary.completedAtMs,
    retainedUntilMs: record.retainedUntilMs,
    publication: record.publication,
    expiresAtMs: record.summary.completedAtMs + PUBLICATION_WINDOW_MS,
    claimable,
    asOfMs: now,
  })
  // 夹具的窗口常量必须与客户端合同同源，否则回包校验会先失败。
  assert.equal(WINDOW, PUBLICATION_WINDOW_MS)

  // 窗口内：私存回包可读，标签「未上榜」，详情页因此出现「预览并上榜」。
  const fresh = readPrivateResult(privateResult(RESULT_ID, {
    summary: summary({ completedAtMs: now - hour }),
    savedAtMs: now - hour + 500,
    retainedUntilMs: now - hour + 1209600000,
  }), now)
  assert.ok(fresh)
  assert.equal(publicationStateLabels[fresh.publication.state], '未上榜')
  const freshView = view(fresh)
  assert.equal(publicationActions(freshView, { pending: false, now }).publish, true)
  assert.equal(publicationActions(freshView, { pending: false, now }).withdraw, false)

  // 边界严格按 `now < expiresAtMs`：到期前一毫秒仍可发布，到期时刻起关闭。
  assert.equal(publicationActions(freshView, { pending: false, now: freshView.expiresAtMs - 1 }).publish, true)
  assert.equal(publicationActions(freshView, { pending: false, now: freshView.expiresAtMs }).publish, false)

  // 窗口内已公开的记录同样可读，标签「已上榜」——这是原「公开状态待核对」用例依赖的事实。
  const published = readPrivateResult(publishedResult(), now)
  assert.ok(published)
  assert.equal(publicationStateLabels[published.publication.state], '已上榜')

  // 窗口外（完成后 169 小时，仍在 14 天保留期内）：已公开记录不再可读，
  // 详情页按读失败显示「暂未读取」而不是「已上榜」；未上榜记录也不再出现发布入口。
  const staleAt = now - 169 * hour
  assert.equal(readPrivateResult(publishedResult(staleAt), now), undefined)
  const stale = readPrivateResult(privateResult(RESULT_ID, {
    summary: summary({ completedAtMs: staleAt }),
    savedAtMs: staleAt + 500,
    retainedUntilMs: staleAt + 1209600000,
  }), now)
  assert.ok(stale)
  const staleActions = publicationActions(view(stale), { pending: false, now })
  assert.equal(staleActions.publish, false)
  assert.equal(staleActions.withdraw, false)
})

test('待核对时的核对未决：不放弃待核对状态，也不开放新的写动作', async (t) => {
  const f = host(await artifact(t, true))
  const detail = f.mount(paths.detail, {}, { resultId: RESULT_ID })
  t.after(detail.close)
  f.calls[0].reply(publishedResult())
  await tick()
  detail.tap('撤回上榜成绩')
  f.calls[1].reply(publicationPreview({ state: 'published', eligible: false, publicItem: null }))
  await tick()
  detail.tap('history-publication-sheet', 'confirm')
  f.calls[2].reply({ code: 'service_unavailable', message: 'fixture', details: null }, 503)
  await tick()
  assert.equal(detail.state('remoteLabel'), '待核对')

  detail.tap('核对后删除')
  detail.tap('history-publication-sheet', 'confirm')
  const unpublishKey = String(f.calls[2].request.headers['Idempotency-Key'])
  f.calls[3].reply({ action: 'unpublish', key: unpublishKey, outcome: 'unresolved' })
  await tick()
  assert.equal(detail.state('sheet'), 'check-delete')
  assert.match(String(detail.state('feedback')), /未决不代表没有提交/)
  assert.equal(f.calls.length, 4)
  assert.equal(detail.state('remoteLabel'), '待核对')
  assert.deepEqual(f.forbiddenCalls, [])
})
