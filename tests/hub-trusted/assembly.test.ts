/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hubHistoryResults } from '../../src/features/history/hub-results-runtime.ts'
import { createHubTrustedAssembly } from '../../src/platform/wechat/hub-trusted.ts'

const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const ENVIRONMENT = 'fixture-deploy'
const APP_ID = '00000000-0000-4000-8000-000000000001'
const USER = 'aabbccdd-1234-4321-a123-000000000001'
const TOKEN = 'A'.repeat(43)
const EXPIRES = '2031-01-01T00:00:00.012+00:00'
const BASE = `${ORIGIN}/api/v1/apps/${APP}`
const RESULTS = `${BASE}/precision-speed/me/results`
const encoder = new TextEncoder()

interface Recorded {
  readonly url: string
  readonly method: string
  readonly header: Record<string, string>
  readonly data: ArrayBuffer | undefined
  reply: (status: number, body?: unknown, headers?: Record<string, string>) => void
  fail: (message: string) => void
}

function bytes(body: unknown): ArrayBuffer {
  return encoder.encode(JSON.stringify(body)).buffer as ArrayBuffer
}

function fakeRequest() {
  const calls: Recorded[] = []
  let aborted = 0
  const request: WechatRequest = (options) => {
    const entry: Recorded = {
      url: options.url,
      method: options.method,
      header: options.header,
      data: options.data,
      reply(status, body, headers = {}) {
        options.success({
          statusCode: status,
          data: body === undefined ? new ArrayBuffer(0) : bytes(body),
          header: { 'x-request-id': 'fixture', 'cache-control': 'no-store', 'content-type': 'application/json', ...headers },
        })
      },
      fail(message) {
        options.fail({ errMsg: message })
      },
    }
    calls.push(entry)
    return {
      abort() {
        aborted += 1
      },
      onHeadersReceived() {},
      offHeadersReceived() {},
    }
  }
  return {
    request,
    calls,
    get aborted() {
      return aborted
    },
  }
}

function controlledLogin() {
  let resolve!: (value: string) => void
  let reject!: (reason: unknown) => void
  const result = new Promise<string>((onValue, onError) => {
    resolve = onValue
    reject = onError
  })
  return { task: { result, cancel: () => {} }, resolve, reject }
}

async function settle() {
  for (let index = 0; index < 8; index++) {
    await Promise.resolve()
  }
}

function random(length: number) {
  return Promise.resolve(Uint8Array.from({ length }, (_, index) => index + 1))
}

function config(patch: Record<string, unknown> = {}) {
  return {
    trusted: '1',
    origin: ORIGIN,
    app: APP,
    environment: ENVIRONMENT,
    appId: APP_ID,
    maxClockSkewMs: '0',
    ...patch,
  }
}

function assemblyWith(patch: Record<string, unknown> = {}) {
  const fake = fakeRequest()
  const login = controlledLogin()
  const now = Date.parse(EXPIRES) - 60_000
  const assembly = createHubTrustedAssembly(config(patch), { request: fake.request, login: () => login.task, random, now: () => now })
  return { fake, login, assembly }
}

let codeSequence = 0

async function signIn(fake: ReturnType<typeof fakeRequest>, login: ReturnType<typeof controlledLogin>, assembly: NonNullable<ReturnType<typeof createHubTrustedAssembly>>) {
  const pending = assembly.session.loginFromIntent()
  login.resolve(`fixture-code-${++codeSequence}`)
  await settle()
  fake.calls.at(-1)!.reply(201, { token: TOKEN, token_type: 'Bearer', expires_at: EXPIRES, user: { id: USER } })
  return pending.result
}

test('门控关闭、配置不全或应用 UUID 非法时不装配且零副作用', () => {
  for (const invalid of [
    config({ trusted: undefined }),
    config({ trusted: '0' }),
    config({ trusted: 'true' }),
    config({ origin: undefined }),
    config({ app: undefined }),
    config({ environment: undefined }),
    config({ environment: ' ' }),
    config({ appId: undefined }),
    config({ appId: 'not-a-uuid' }),
    { trusted: '1', origin: 'https://hub.example.invalid/path', app: APP, environment: ENVIRONMENT, appId: APP_ID },
  ]) {
    assert.equal(createHubTrustedAssembly(invalid as never, { request: fakeRequest().request }), undefined)
  }
})

test('受信装配产出排行端口且默认不登录、零请求', () => {
  const { fake, assembly } = assemblyWith()
  assert.ok(assembly)
  assert.equal(assembly.ranking.maxClockSkewMs, 0)
  assert.equal(assembly.session.community !== undefined, true)
  assert.equal(assembly.session.results !== undefined, true)
  assert.equal(fake.calls.length, 0)
  assert.equal(hubHistoryResults.available(), false)
})

test('注入替身下历史单例随受信装配打通读取与失败的可见结果', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const unbind = assembly.bindResults()
  assert.equal(hubHistoryResults.available(), false)

  const signed = await signIn(fake, login, assembly)
  assert.equal(signed.ok && signed.value.kind, 'signed-in')
  assert.equal(hubHistoryResults.available(), true)
  assert.equal(hubHistoryResults.scope()?.appId, APP_ID)

  const listed = hubHistoryResults.list()
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'GET')
  assert.equal(call.url, `${RESULTS}?limit=20`)
  assert.equal(call.header.Authorization, `Bearer ${TOKEN}`)
  call.reply(503, { code: 'service_unavailable', message: 'fixture', details: null })
  const result = await listed.result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'UNAVAILABLE')

  // 网络失败同样落到可见错误码。
  const failing = hubHistoryResults.list()
  fake.calls.at(-1)!.fail('socket closed')
  const failure = await failing.result
  assert.equal(failure.ok, false)
  assert.equal((failure as { error: { code: string } }).error.code, 'UNAVAILABLE')

  // 取消在途请求得到 CANCELLED。
  const cancelable = hubHistoryResults.list()
  cancelable.cancel()
  const cancelled = await cancelable.result
  assert.equal(cancelled.ok, false)
  assert.equal((cancelled as { error: { code: string } }).error.code, 'CANCELLED')

  unbind()
  assert.equal(hubHistoryResults.available(), false)
})

test('话题绑定在受信装配后处于游客可读状态，未知路径仍被拒绝', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const unbind = assembly.bindTopics()
  const community = assembly.session.community!
  assert.equal(community.current().kind, 'unavailable')
  assert.equal(assembly.session.confirmGuest(community.current()), true)
  const guest = community.current()
  assert.equal(guest.kind, 'guest')
  await assert.rejects(community.requestOnce(guest, {
    method: 'GET',
    url: `${BASE}/precision-speed/community/me/context`,
    headers: { 'Cache-Control': 'no-store' },
    cache: 'no-store',
    redirect: 'error',
    retries: 0,
    credentials: 'omit',
  }).result)
  assert.equal(fake.calls.length, 0)
  // 登录在这组用例中未触发，避免遗留未结算的取码任务。
  login.resolve('unused')
  unbind()
})

test('排行传输按精确目标发送匿名 GET，且响应交给控制器判定', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const board = assembly.ranking.board
  const request = {
    url: `${BASE}/precision-speed/leaderboard?limit=20`,
    method: 'GET' as const,
    headers: { 'Accept': 'application/json', 'Cache-Control': 'no-store' } as const,
    credentials: 'omit' as const,
    redirect: 'error' as const,
    cache: 'no-store' as const,
    maxResponseBytes: 1024,
    timeoutMs: 5000,
  }
  const task = board(request)
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'GET')
  assert.equal(call.url, request.url)
  assert.equal(Object.keys(call.header).some(name => /authorization|cookie/i.test(name)), false)
  call.reply(200, { items: [], nextCursor: null, asOfMs: 1 })
  const response = await task.result
  assert.equal(response.status, 200)
  assert.equal(response.source.finalUrl, request.url)
  assert.deepEqual(response.headers, [['x-request-id', 'fixture'], ['cache-control', 'no-store'], ['content-type', 'application/json']])
  login.resolve('unused')
})

test('历史写动作在安全随机不可用时显式不可用，不伪造动作键', async () => {
  const fake = fakeRequest()
  const login = controlledLogin()
  const now = Date.parse(EXPIRES) - 60_000
  const assembly = createHubTrustedAssembly(config(), {
    request: fake.request,
    login: () => login.task,
    // 随机源始终失败：动作键池保持为空。
    random: () => Promise.reject(new Error('no entropy')),
    now: () => now,
  })!
  assembly.bindResults()
  await signIn(fake, login, assembly)
  assert.equal(hubHistoryResults.available(), true)
  assert.equal(hubHistoryResults.createActionKey(), undefined)
})
