import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommunitySources } from '../../src/features/community-author/sources.ts'
import { hubHistoryResults } from '../../src/features/history/hub-results-runtime.ts'
import { provenanceScopeKey } from '../../src/features/history/index.ts'
import { createHubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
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
const COMMUNITY = `${BASE}/precision-speed/community`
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
    trusted: true,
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

test('门控关闭是不装配也不报错的正常态', () => {
  const fake = fakeRequest()
  assert.equal(createHubTrustedAssembly(config({ trusted: false }), { request: fake.request }), undefined)
  assert.equal(fake.calls.length, 0)
})

test('门控打开而配置不合格时立刻抛错，不退化成闭锁', () => {
  for (const [patch, key] of [
    [{ origin: undefined }, 'VITE_PRECISION_SPEED_HUB_ORIGIN'],
    [{ origin: 'http://hub.example.invalid' }, 'VITE_PRECISION_SPEED_HUB_ORIGIN'],
    [{ origin: 'https://hub.example.invalid/path' }, 'VITE_PRECISION_SPEED_HUB_ORIGIN'],
    [{ app: undefined }, 'VITE_PRECISION_SPEED_HUB_APP'],
    [{ app: 'Not_An_App' }, 'VITE_PRECISION_SPEED_HUB_APP'],
    [{ environment: undefined }, 'VITE_PRECISION_SPEED_HUB_ENVIRONMENT'],
    [{ environment: ' ' }, 'VITE_PRECISION_SPEED_HUB_ENVIRONMENT'],
    [{ appId: undefined }, 'VITE_PRECISION_SPEED_HUB_APP_ID'],
    [{ appId: 'not-a-uuid' }, 'VITE_PRECISION_SPEED_HUB_APP_ID'],
    [{ maxClockSkewMs: '70000' }, 'VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS'],
    [{ maxClockSkewMs: 'soon' }, 'VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS'],
  ] as const) {
    const fake = fakeRequest()
    assert.throws(() => createHubTrustedAssembly(config(patch) as never, { request: fake.request }), new RegExp(key))
    assert.equal(fake.calls.length, 0)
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
  assert.equal(assembly.session.confirmGuest().ok, true)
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

test('安全随机不可用时登录与历史写动作都显式不可用，不伪造动作键', async () => {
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
  // 创建会话也是必须带 `Idempotency-Key` 的 POST，而键只来自这个随机源：
  // 池空时登录本身判不可用，不发请求，也不会伪造一枚键。
  const task = assembly.session.loginFromIntent()
  login.resolve(`fixture-code-${++codeSequence}`)
  await settle()
  assert.deepEqual(await task.result, { ok: false, error: { kind: 'unavailable' } })
  assert.equal(fake.calls.length, 0)
  assert.equal(hubHistoryResults.available(), false)
  assert.equal(hubHistoryResults.createActionKey(), undefined)
})

test('公网出口自查随受信装配交付，只对精确目标发一次匿名 GET 并保留响应正文', async () => {
  const { fake, assembly } = assemblyWith()
  assert.ok(assembly)
  const url = `${BASE}/precision-speed/public-egress`
  const lookup = assembly.publicEgress.get({ url, maxResponseBytes: 4096, deadlineMs: Date.now() + 1_200 })
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'GET')
  assert.equal(call.url, url)
  assert.equal(call.header.Authorization, undefined)
  assert.equal(call.header.Accept, 'application/json')
  call.reply(200, { ipAddress: '8.8.4.4' })
  const response = await lookup.result
  assert.equal(response.status, 200)
  assert.equal(response.responseUrl, url)
  assert.equal(new TextDecoder().decode(new Uint8Array(response.body)), '{"ipAddress":"8.8.4.4"}')
})

function communitySourcesFor(assembly: NonNullable<ReturnType<typeof createHubTrustedAssembly>>) {
  return createCommunitySources({
    community: assembly.community.client,
    identity: createHubCommunityIdentity(assembly.community),
    createActionKey: assembly.community.createActionKey,
    confirmGuestRead: assembly.community.confirmGuestRead,
    media: assembly.community.media,
  })
}

test('冷启动无会话时打开社区页提升为游客，公开列表请求才真的出站', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const sources = communitySourcesFor(assembly)
  const community = assembly.session.community!
  const asOfMs = Date.parse(EXPIRES) - 60_000
  assert.equal(community.current().kind, 'unavailable')
  // 提升前公开读被内核拒绝，请求根本不出站。
  await assert.rejects(sources.reads.list(), error => error instanceof Error && error.message === 'UNAVAILABLE')
  assert.equal(fake.calls.length, 0)

  sources.confirmGuestRead()
  assert.equal(community.current().kind, 'guest')
  const listed = sources.reads.list()
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'GET')
  assert.equal(call.url, `${COMMUNITY}/posts?limit=20`)
  assert.equal(call.header.Authorization, undefined)
  call.reply(200, { items: [], nextCursor: null, asOfMs })
  assert.deepEqual(await listed, { items: [], nextCursor: null, asOfMs })

  // 提升只开公开读：私有读与发帖仍需登录，不被顺手放行。
  const context = await assembly.community.client.context().result
  assert.equal(context.ok, false)
  assert.equal((context as { error: { code: string } }).error.code, 'AUTH_REQUIRED')
  const posted = assembly.community.client.prepareFirstPost(
    { draftId: 'd1', category: 'networkExperience', title: '合成标题', body: '正文' },
    { key: '11111111-1111-4111-8111-111111111111', startedAtMs: asOfMs },
  )
  assert.equal(posted.ok, false)
  assert.equal((posted as { error: { code: string } }).error.code, 'AUTH_REQUIRED')
  assert.equal(fake.calls.length, 1)
  login.resolve('unused-guest-read')
})

test('已登录时打开社区页不触发提升，列表仍带唯一 Bearer', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const sources = communitySourcesFor(assembly)
  const signed = await signIn(fake, login, assembly)
  assert.equal(signed.ok && signed.value.kind, 'signed-in')
  const community = assembly.session.community!
  const asOfMs = Date.parse(EXPIRES) - 60_000
  assert.equal(community.current().kind, 'member')
  assert.equal(sources.confirmGuestRead(), false)
  assert.equal(community.current().kind, 'member')

  const listed = sources.reads.list()
  const call = fake.calls.at(-1)!
  assert.equal(call.url, `${COMMUNITY}/posts?limit=20`)
  assert.equal(call.header.Authorization, `Bearer ${TOKEN}`)
  call.reply(200, { items: [], nextCursor: null, asOfMs })
  assert.deepEqual(await listed, { items: [], nextCursor: null, asOfMs })
})

test('成员公开读收到 401 只闭锁会话，不自动降级为游客', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const sources = communitySourcesFor(assembly)
  const signed = await signIn(fake, login, assembly)
  assert.equal(signed.ok && signed.value.kind, 'signed-in')
  const community = assembly.session.community!
  const issued = fake.calls.length

  const listed = sources.reads.list()
  fake.calls.at(-1)!.reply(401, { code: 'unauthorized', message: 'denied', details: null }, { 'WWW-Authenticate': 'Bearer' })
  await assert.rejects(listed, error => error instanceof Error && error.message === 'AUTH_REQUIRED')
  assert.equal(community.current().kind, 'unavailable')

  // 内核不会把 401 后的快照当游客：没有显式提升就再也不会出站，也不自动提升。
  await assert.rejects(sources.reads.list(), error => error instanceof Error && error.message === 'UNAVAILABLE')
  assert.equal(fake.calls.length, issued + 1)
  assert.equal(community.current().kind, 'unavailable')
})

function provenanceRecord(overrides: { readonly completedAt?: number, readonly scope?: string, readonly retainedUntilMs?: number } = {}) {
  const completedAt = overrides.completedAt ?? Date.parse(EXPIRES) - 60_000
  return {
    id: 'local-v1-1795000000000-fixture-1',
    source: 'v1-local' as const,
    nodeId: 'site-a',
    nodeLabel: '上海测速节点',
    completedAt,
    networkType: 'wifi' as const,
    latencyMs: 19,
    downloadMbps: 0.512,
    uploadMbps: 1.024,
    remote: {
      resultId: '11111111-1111-4111-8111-111111111111',
      resultRevision: 'fixture-result-1',
      comparisonKey: 'fixture-comparison-key',
      retainedUntilMs: overrides.retainedUntilMs ?? Date.parse(EXPIRES) + 86_400_000,
      summary: {
        nodeId: 'site-a',
        methodId: 'speedtest-cn-v3',
        completedAtMs: completedAt,
        downloadBps: 512_000,
        uploadBps: 1_024_000,
        latencyMs: 19,
      },
      scope: overrides.scope ?? provenanceScopeKey({
        deployment: ENVIRONMENT,
        apiTarget: ORIGIN,
        appId: APP_ID,
        subjectKind: 'member',
        subjectId: USER,
      }),
    },
  }
}

test('比较资格由本机记录的保存回执给出，换号、过期与无回执都不提供', async () => {
  const { fake, login, assembly } = assemblyWith()
  assert.ok(assembly)
  const readEvidence = assembly.ranking.comparison.readEvidence
  const scope = { origin: ORIGIN, app: APP }

  // 未登录：没有可核对的当前主体，任何回执都不提供资格。
  assert.equal(readEvidence(provenanceRecord() as never, scope), undefined)

  const signed = await signIn(fake, login, assembly)
  assert.equal(signed.ok && signed.value.kind, 'signed-in')

  assert.deepEqual(readEvidence(provenanceRecord() as never, scope), {
    summary: provenanceRecord().remote.summary,
    attribution: { status: 'saved', comparisonKey: 'fixture-comparison-key', retainedUntilMs: Date.parse(EXPIRES) + 86_400_000 },
  })
  // 页面拿的是环境里的原始 origin：带尾斜杠或大小写不同也必须认作同一来源。
  assert.ok(readEvidence(provenanceRecord() as never, { origin: `${ORIGIN.toUpperCase()}/`, app: APP }))
  // 未保存到远端、保留期已过、作用域不是当前主体、换到别的应用：一律不提供。
  assert.equal(readEvidence({ ...provenanceRecord(), remote: undefined } as never, scope), undefined)
  assert.equal(readEvidence(provenanceRecord({ retainedUntilMs: Date.parse(EXPIRES) - 60_000 }) as never, scope), undefined)
  assert.equal(readEvidence(provenanceRecord({ scope: 'other-subject' }) as never, scope), undefined)
  assert.equal(readEvidence(provenanceRecord() as never, { origin: ORIGIN, app: 'ps-b' }), undefined)
  assert.equal(readEvidence(provenanceRecord() as never, { origin: 'https://other.example.invalid', app: APP }), undefined)
})
