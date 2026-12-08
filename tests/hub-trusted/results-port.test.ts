import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hubHistoryResults } from '../../src/features/history/hub-results-runtime.ts'
import { createHubSessionClient } from '../../src/platform/hub/index.ts'
import { scopedResultsRequest } from '../../src/platform/hub/results-port.ts'

const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const ENVIRONMENT = 'fixture-deploy'
const APP_ID = '00000000-0000-4000-8000-000000000001'
const USER = 'aabbccdd-1234-4321-a123-000000000001'
const TOKEN = 'A'.repeat(43)
const EXPIRES = '2031-01-01T00:00:00.012+00:00'
const BASE = `${ORIGIN}/api/v1/apps/${APP}`
const RESULTS = `${BASE}/precision-speed/me/results`
const SESSION_ACTION_KEY = '11111111-1111-4111-8111-111111111111'

function controlled<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  let cancelled = 0
  const result = new Promise<T>((onValue, onError) => {
    resolve = onValue
    reject = onError
  })
  return {
    task: {
      result,
      cancel() {
        cancelled++
      },
    },
    resolve,
    reject,
    get cancelled() {
      return cancelled
    },
  }
}

function response(status: number, body?: unknown, headers: Record<string, string> = {}): HubHttpResponse {
  return { status, body, headers: { 'X-Request-Id': 'test', 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers } }
}

function issued(userId = USER) {
  return response(201, { token: TOKEN, token_type: 'Bearer', expires_at: EXPIRES, user: { id: userId } })
}

function fixture(options: { resultsBinding?: boolean } = {}) {
  let now = Date.parse(EXPIRES) - 60_000
  const calls: { request: unknown, response: ReturnType<typeof controlled<HubHttpResponse>>, auth?: string }[] = []
  const codes: ReturnType<typeof controlled<string>>[] = []
  const host = {
    requestLoginCode() {
      const code = controlled<string>()
      codes.push(code)
      return code.task
    },
    requestOnce(request: { headers: Readonly<Record<string, string>> }) {
      const reply = controlled<HubHttpResponse>()
      calls.push({ request, response: reply, auth: request.headers.Authorization })
      return reply.task
    },
  }
  const resultsBinding = options.resultsBinding === false ? undefined : { pathPrefix: '/precision-speed', access: () => 'member' as const }
  const client = createHubSessionClient(
    { origin: ORIGIN, app: APP },
    host,
    () => now,
    { environment: ENVIRONMENT, pathPrefix: '/precision-speed/community', access: () => 'public' as const },
    resultsBinding,
    // 创建会话是必须带 `Idempotency-Key` 的 POST；这一组用例验证成绩出口，登录只需能走通。
    { create: async () => SESSION_ACTION_KEY },
  )
  return {
    calls,
    codes,
    host,
    client,
    now: () => now,
    setNow(value: number) {
      now = value
    },
  }
}

let codeSequence = 0

async function startCode(f: ReturnType<typeof fixture>, code = `fixture-code-${++codeSequence}`) {
  f.codes.at(-1)!.resolve(code)
  // 创建会话在发请求前多一步异步取 `Idempotency-Key`，登录请求比旧流程晚一个微任务到达宿主。
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  return code
}

async function login(f: ReturnType<typeof fixture>, userId = USER) {
  const task = f.client.loginFromIntent()
  await startCode(f)
  f.calls.at(-1)!.response.resolve(issued(userId))
  return task.result
}

test('成绩出口缺独立绑定或部署标识时闭锁，不发请求', () => {
  const noBinding = fixture({ resultsBinding: false })
  assert.equal(noBinding.client.results, undefined)
  const noEnvironment = createHubSessionClient(
    { origin: ORIGIN, app: APP },
    {
      requestOnce() {
        throw new Error('no request')
      },
      requestLoginCode() {
        throw new Error('no code')
      },
    },
    () => 0,
    { environment: ' ', pathPrefix: '/precision-speed/community', access: () => 'public' },
    { pathPrefix: '/precision-speed', access: () => 'member' },
  )
  assert.equal(noEnvironment.results, undefined)
})

test('游客态与未登录态下成绩出口拒绝，不产生网络请求', async () => {
  const f = fixture()
  const results = f.client.results
  assert.ok(results)
  const initial = results.current()
  assert.equal(initial.kind, 'unavailable')
  await assert.rejects(results.requestOnce(initial, {
    method: 'GET',
    path: `${RESULTS}`,
    headers: { 'Cache-Control': 'no-store' },
  }).result)
  assert.equal(f.calls.length, 0)
})

test('成员请求只带唯一 Bearer，精确路径与查询经出口校验', async () => {
  const f = fixture()
  await login(f)
  const results = f.client.results!
  const member = results.current()
  assert.equal(member.kind, 'member')

  const task = results.requestOnce(member, {
    method: 'GET',
    path: RESULTS,
    query: [['limit', '20']],
    headers: { 'Cache-Control': 'no-store' },
  })
  const call = f.calls.at(-1)!
  assert.equal((call.request as { url: string }).url, `${RESULTS}?limit=20`)
  assert.equal(call.request.method ?? (call.request as { method: string }).method, 'GET')
  assert.equal(call.auth, `Bearer ${TOKEN}`)
  call.response.resolve(response(200, { items: [], nextCursor: null, asOfMs: f.now() }))
  assert.equal((await task.result).status, 200)
})

test('写请求必须带合同头；未知路径、额外头、错误方法一律拒绝', async () => {
  const f = fixture()
  await login(f)
  const results = f.client.results!
  const member = results.current()
  const before = f.calls.length
  const rejected = [
    // 额外头（尤其 Authorization）不能借用出口。
    { method: 'GET' as const, path: RESULTS, headers: { 'Cache-Control': 'no-store', 'Authorization': 'Bearer x' } },
    // 未知路径。
    { method: 'GET' as const, path: `${BASE}/precision-speed/me/other`, headers: { 'Cache-Control': 'no-store' } },
    // 成员出口之外的方法。
    { method: 'POST' as const, path: RESULTS, headers: { 'Cache-Control': 'no-store' }, body: { a: 1 } },
    // 缺 Idempotency-Key。
    { method: 'PUT' as const, path: `${RESULTS}/${APP_ID}/publication`, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }, body: { expectedPublicationRevision: 'r' } },
    // 缺缓存策略。
    { method: 'GET' as const, path: RESULTS, headers: {} },
  ]
  for (const request of rejected) {
    await assert.rejects(results.requestOnce(member, request).result)
  }
  assert.equal(f.calls.length, before)
})

test('换号后旧作用域请求被拒绝，迟到结果不落到新代', async () => {
  const f = fixture()
  await login(f)
  const results = f.client.results!
  const first = results.current()
  const pending = results.requestOnce(first, { method: 'GET', path: RESULTS, headers: { 'Cache-Control': 'no-store' } })
  // 触发换号：新登录返回另一主体。
  const swap = f.client.loginFromIntent()
  await startCode(f)
  f.calls.at(-1)!.response.resolve(issued('aabbccdd-1234-4321-a123-000000000002'))
  const result = await swap.result
  assert.equal(result.ok && result.value.kind, 'confirm-identity')
  // 旧作用域的请求随换号被取消；这里不再探「游客确认会不会被换号待确认拦住」——
  // 那个时序门禁已删除（见 hub-session 用例），保留断言会让本条用例改成验证另一件事。
  await assert.rejects(pending.result)
  const latest = results.current()
  assert.equal(latest.kind, 'unavailable')
})

test('当前代 401 关闭成绩出口，后续请求不可用', async () => {
  const f = fixture()
  await login(f)
  const results = f.client.results!
  const member = results.current()
  const task = results.requestOnce(member, { method: 'GET', path: RESULTS, headers: { 'Cache-Control': 'no-store' } })
  f.calls.at(-1)!.response.resolve(response(401, { code: 'unauthorized', message: 'x', details: null }, { 'WWW-Authenticate': 'Bearer' }))
  await assert.rejects(task.result)
  assert.equal(results.current().kind, 'unavailable')
  const count = f.calls.length
  await assert.rejects(results.requestOnce(member, { method: 'GET', path: RESULTS, headers: { 'Cache-Control': 'no-store' } }).result)
  assert.equal(f.calls.length, count)
})

test('scopedResultsRequest 拒绝跳转策略、缺限体外的正文与非成员', () => {
  const binding = { pathPrefix: '/precision-speed', access: () => 'member' as const }
  const base = `${BASE}`
  assert.equal(scopedResultsRequest(base, '/precision-speed', binding, 'guest', {
    method: 'GET',
    path: RESULTS,
    headers: { 'Cache-Control': 'no-store' },
  }), undefined)
  assert.equal(scopedResultsRequest(base, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: `${RESULTS}?limit=20`,
    headers: { 'Cache-Control': 'no-store' },
  }), undefined)
  const ok = scopedResultsRequest(base, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: RESULTS,
    query: [['limit', '20']],
    headers: { 'Cache-Control': 'no-store' },
  })
  assert.ok(ok)
  assert.equal(ok.url, `${RESULTS}?limit=20`)
  assert.equal(ok.redirect, 'error')
  assert.equal(ok.credentials, 'omit')
  assert.equal(ok.retries, 0)
})

test('历史单例在无绑定时保持不可用且零请求', async () => {
  assert.equal(hubHistoryResults.available(), false)
  const result = await hubHistoryResults.list().result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'UNAVAILABLE')
})

test('写路由精确匹配：删除带版本头、发布带 JSON 正文、认领走成员路由', () => {
  const binding = { pathPrefix: '/precision-speed', access: () => 'member' as const }
  const resultId = 'd0000000-0000-4000-8000-000000000003'
  const actionKey = 'd0000000-0000-4000-8000-000000000002'
  const key = { 'Idempotency-Key': actionKey }
  const accepted = [
    { method: 'DELETE' as const, path: `${RESULTS}/${resultId}`, headers: { 'Cache-Control': 'no-store', ...key, 'X-Expected-Result-Revision': 'rev-1' } },
    { method: 'DELETE' as const, path: `${RESULTS}/${resultId}/publication`, headers: { 'Cache-Control': 'no-store', ...key, 'X-Expected-Publication-Revision': 'pub-1' } },
    { method: 'PUT' as const, path: `${RESULTS}/${resultId}/publication`, headers: { 'Cache-Control': 'no-store', ...key, 'Content-Type': 'application/json' }, body: { expectedPublicationRevision: 'pub-1' } },
    // 保存用路径上的 resultId 作幂等键，正文是 { summary, intent }。
    { method: 'PUT' as const, path: `${RESULTS}/${resultId}`, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }, body: { summary: { nodeId: 'a1', methodId: 'm1', completedAtMs: 1730000000000, downloadBps: 100000000, uploadBps: 20000000, latencyMs: 20 }, intent: 'auto' } },
    // 认领预览是必须带动作键的空正文 POST。
    { method: 'POST' as const, path: `${RESULTS}/${resultId}/claim-preview`, headers: { 'Cache-Control': 'no-store', ...key } },
    { method: 'GET' as const, path: `${RESULTS}/receipts/delete/${actionKey}`, headers: { 'Cache-Control': 'no-store' } },
  ]
  for (const request of accepted) {
    const outgoing = scopedResultsRequest(BASE, '/precision-speed', binding, 'member', request)
    assert.ok(outgoing, `应接受 ${request.method} ${request.path}`)
  }
  const rejected = [
    // 删除缺动作键。
    { method: 'DELETE' as const, path: `${RESULTS}/${resultId}`, headers: { 'Cache-Control': 'no-store', 'X-Expected-Result-Revision': 'rev-1' } },
    // 删除同时带私存与公开版本头。
    { method: 'DELETE' as const, path: `${RESULTS}/${resultId}/publication`, headers: { 'Cache-Control': 'no-store', ...key, 'X-Expected-Result-Revision': 'rev-1', 'X-Expected-Publication-Revision': 'pub-1' } },
    // 发布缺 JSON 正文。
    { method: 'PUT' as const, path: `${RESULTS}/${resultId}/publication`, headers: { 'Cache-Control': 'no-store', ...key } },
    // 认领预览缺动作键。
    { method: 'POST' as const, path: `${RESULTS}/${resultId}/claim-preview`, headers: { 'Cache-Control': 'no-store' } },
    // 保存不接受 Idempotency-Key。
    { method: 'PUT' as const, path: `${RESULTS}/${resultId}`, headers: { 'Cache-Control': 'no-store', ...key, 'Content-Type': 'application/json' }, body: { summary: { nodeId: 'a1', methodId: 'm1', completedAtMs: 1730000000000, downloadBps: 100000000, uploadBps: 20000000, latencyMs: 20 }, intent: 'auto' } },
    // 回执动作只能是合同枚举。
    { method: 'GET' as const, path: `${RESULTS}/receipts/unknown/${actionKey}`, headers: { 'Cache-Control': 'no-store' } },
  ]
  for (const request of rejected) {
    assert.equal(scopedResultsRequest(BASE, '/precision-speed', binding, 'member', request), undefined, `应拒绝 ${request.method} ${request.path}`)
  }
})

test('游客档位只在 guest 快照下出站，按合同绑定 PrecisionGuest 且不放行发布与认领', async () => {
  const f = fixture()
  const results = f.client.results!
  const guestToken = 'g'.repeat(43)

  // 未登录/成员态都不能借游客档位出站。
  await assert.rejects(results.requestAsGuest!(guestToken, {
    method: 'GET',
    path: `${RESULTS}/receipts/save/${APP_ID}`,
    headers: { 'Cache-Control': 'no-store' },
  }).result)
  assert.equal(f.calls.length, 0)

  assert.equal(f.client.confirmGuest().ok, true)
  assert.equal(results.current().kind, 'guest')

  // 保存：路径上的轮次 id 是幂等键，头里只多出游客认证。
  const save = results.requestAsGuest!(guestToken, {
    method: 'PUT',
    path: `${RESULTS}/${APP_ID}`,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
    body: { summary: { nodeId: 'site-a', methodId: 'speedtest-cn-v3', completedAtMs: 1, downloadBps: 1, uploadBps: 1, latencyMs: 1 }, intent: 'auto' },
  })
  const call = f.calls.at(-1)!
  assert.equal(call.auth, `PrecisionGuest ${guestToken}`)
  assert.equal((call.request as { url: string }).url, `${RESULTS}/${APP_ID}`)
  call.response.resolve(response(201, { action: 'save', key: APP_ID, outcome: 'applied' }))

  // 401 不关闭会话、不改快照：游客令牌失效不是会话失效，由上报端口重签一次。
  const expired = results.requestAsGuest!(guestToken, {
    method: 'GET',
    path: `${RESULTS}/receipts/save/${APP_ID}`,
    headers: { 'Cache-Control': 'no-store' },
  })
  f.calls.at(-1)!.response.resolve(response(401, { code: 'unauthorized', message: 'x', details: null }))
  const expiredResponse = await expired.result
  assert.equal(expiredResponse.status, 401)
  assert.equal(results.current().kind, 'guest')

  assert.equal((await save.result).status, 201)

  // 发布与认领只对成员开放：游客档位必须拒绝且不发请求。
  const before = f.calls.length
  const refused = [
    { method: 'PUT' as const, path: `${RESULTS}/${APP_ID}/publication`, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': 'ab'.repeat(16) }, body: { expectedPublicationRevision: 'r' } },
    { method: 'POST' as const, path: `${RESULTS}/${APP_ID}/claim-preview`, headers: { 'Cache-Control': 'no-store' } },
  ]
  for (const request of refused) {
    await assert.rejects(results.requestAsGuest!(guestToken, request).result)
  }
  assert.equal(f.calls.length, before)

  // 令牌形状不合规（空白/控制符）也不出站，避免头注入。
  await assert.rejects(results.requestAsGuest!('bad token', {
    method: 'GET',
    path: `${RESULTS}/receipts/save/${APP_ID}`,
    headers: { 'Cache-Control': 'no-store' },
  }).result)
  assert.equal(f.calls.length, before)
})
