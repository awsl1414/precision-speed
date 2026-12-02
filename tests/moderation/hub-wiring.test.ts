/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import { ModerationError } from '../../src/features/moderation/client.ts'
import { createModerationSources } from '../../src/features/moderation/sources.ts'
import { createHubTrustedAssembly } from '../../src/platform/wechat/hub-trusted.ts'

const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const ENVIRONMENT = 'fixture-deploy'
const APP_ID = '00000000-0000-4000-8000-000000000001'
const USER = 'aabbccdd-1234-4321-a123-000000000001'
const TOKEN = 'A'.repeat(43)
const EXPIRES = '2031-01-01T00:00:00.012+00:00'
const BASE = `${ORIGIN}/api/v1/apps/${APP}`
const ROOT = `${BASE}/precision-speed/community`
const REPORT_ID = '0f0f0f0f-0000-4000-8000-000000000001'
const encoder = new TextEncoder()
// B6 的一次性码账本是进程级共享的；跨用例必须用不重复的码，否则会被判重复而不发请求。
let codeSequence = 0

interface Recorded {
  readonly url: string
  readonly method: string
  readonly header: Record<string, string>
  readonly data: ArrayBuffer | undefined
  settled: boolean
  reply: (status: number, body?: unknown) => void
}

function fakeRequest() {
  const calls: Recorded[] = []
  const request: WechatRequest = (options) => {
    const call: Recorded = {
      url: options.url,
      method: options.method,
      header: options.header,
      data: options.data,
      settled: false,
      reply(status, body) {
        call.settled = true
        options.success({
          statusCode: status,
          data: body === undefined ? new ArrayBuffer(0) : encoder.encode(JSON.stringify(body)).buffer as ArrayBuffer,
          header: { 'x-request-id': 'fixture', 'cache-control': 'no-store', 'content-type': 'application/json' },
        })
      },
    }
    calls.push(call)
    return { abort() {}, onHeadersReceived() {}, offHeadersReceived() {} }
  }
  return { request, calls }
}

async function settle() {
  // 登录、身份投影与举报请求跨多层 Promise；用宏任务让在途请求真正送达宿主替身。
  for (let index = 0; index < 4; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function assembly(fake: ReturnType<typeof fakeRequest>) {
  const built = createHubTrustedAssembly({
    trusted: true,
    origin: ORIGIN,
    app: APP,
    environment: ENVIRONMENT,
    appId: APP_ID,
    maxClockSkewMs: '0',
  }, {
    request: fake.request,
    login: () => ({ result: Promise.resolve(`report-fixture-code-${++codeSequence}`), cancel: () => {} }),
    random: length => Promise.resolve(Uint8Array.from({ length }, (_, index) => index + 1)),
    now: () => Date.parse(EXPIRES) - 60_000,
  })
  assert.ok(built)
  return built
}

async function signIn(fake: ReturnType<typeof fakeRequest>, built: ReturnType<typeof assembly>) {
  const login = built.session.loginFromIntent()
  await settle()
  fake.calls.at(-1)!.reply(201, { token: TOKEN, token_type: 'Bearer', expires_at: EXPIRES, user: { id: USER } })
  const result = await login.result
  assert.equal(result.ok, true)
}

/** 身份投影登录后会读取 `me/context`；这里如实回 Hub 当前的固定结论。 */
async function answerContext(fake: ReturnType<typeof fakeRequest>) {
  await settle()
  for (const call of fake.calls) {
    if (!call.settled && call.url === `${ROOT}/me/context`) {
      call.reply(200, { nickname: '合成甲', canModerate: false })
    }
  }
  await settle()
}

function reportsSources(built: ReturnType<typeof assembly>) {
  return createModerationSources({
    client: built.community.moderation,
    identity: createHubCommunityIdentity(built.community),
    createActionKey: built.community.createActionKey,
  })
}

async function failure(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ModerationError, `expected ModerationError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

test('门控开启时举报走 Hub：成员会话发 POST /reports，请求体与动作头按合同', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = reportsSources(built)
  assert.equal(sources.hub, true)

  await signIn(fake, built)
  await answerContext(fake)
  const session = await sources.identity.ensureSession('report')
  assert.equal(session.status, 'ready')

  const mutation = sources.newMutation()
  assert.ok(mutation)
  const pending = sources.client.submit(
    { targetType: 'reply', targetId: REPORT_ID, reason: 'inappropriate' },
    session.credential.sessionToken,
    mutation,
  )
  await settle()
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${ROOT}/reports`)
  assert.equal(call.header.Authorization, `Bearer ${TOKEN}`)
  assert.equal(call.header['Cache-Control'], 'no-store')
  assert.equal(call.header['Content-Type'], 'application/json')
  assert.equal(call.header['Idempotency-Key'], mutation.requestId)
  assert.equal(call.header['X-Mutation-Started-At-Ms'], String(mutation.startedAtMs))
  assert.deepEqual(JSON.parse(new TextDecoder().decode(call.data!)), {
    targetType: 'reply',
    targetId: REPORT_ID,
    reason: 'inappropriate',
  })

  call.reply(201, { result: 'submitted', reportId: REPORT_ID })
  assert.deepEqual(await pending, { result: 'submitted', reportId: REPORT_ID })
})

test('举报自己的内容按 Hub 403 如实失败;无会话时零请求', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = reportsSources(built)

  // 游客状态下发举报：没有成员会话，直接按需要登录拒绝，不产生请求。
  const before = fake.calls.length
  await failure(sources.client.submit({ targetType: 'post', targetId: REPORT_ID, reason: 'spam' }, `hub:1:${USER}`, { requestId: 'k-guest', startedAtMs: 1 }), 'AUTH_REQUIRED')
  assert.equal(fake.calls.length, before)

  await signIn(fake, built)
  await answerContext(fake)
  const session = await sources.identity.ensureSession('report')
  assert.equal(session.status, 'ready')
  const mutation = sources.newMutation()
  assert.ok(mutation)
  const pending = sources.client.submit({ targetType: 'post', targetId: REPORT_ID, reason: 'spam' }, session.credential.sessionToken, mutation)
  await settle()
  fake.calls.at(-1)!.reply(403, { code: 'forbidden', message: 'provider text must not escape', details: null })
  await failure(pending, 'FORBIDDEN')
})

test('维护三路径经同一会话出口发出，非维护者按 403 落到 FORBIDDEN', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = reportsSources(built)
  await signIn(fake, built)
  await answerContext(fake)
  const session = await sources.identity.ensureSession('moderate')
  assert.equal(session.status, 'ready')

  const listed = sources.client.list({ cursor: undefined, limit: 20 }, session.credential.sessionToken)
  await settle()
  const listCall = fake.calls.at(-1)!
  assert.equal(listCall.method, 'GET')
  assert.equal(listCall.url, `${ROOT}/reports?limit=20`)
  assert.equal(listCall.header.Authorization, `Bearer ${TOKEN}`)
  assert.equal(listCall.header['Idempotency-Key'], undefined)
  listCall.reply(403, { code: 'forbidden', message: 'provider text must not escape', details: null })
  await failure(listed, 'FORBIDDEN')

  const detail = sources.client.detail(REPORT_ID, session.credential.sessionToken)
  await settle()
  assert.equal(fake.calls.at(-1)!.url, `${ROOT}/reports/${REPORT_ID}`)
  fake.calls.at(-1)!.reply(200, {
    reportId: REPORT_ID,
    targetType: 'post',
    preview: '预览',
    reason: 'spam',
    reportedAtMs: 1,
    state: 'pending',
    targetRevision: 2,
    body: '正文',
  })
  const loaded = await detail
  assert.deepEqual(loaded.imageIds, [])
  assert.equal(loaded.targetRevision, 2)

  const mutation = sources.newMutation()
  assert.ok(mutation)
  const resolved = sources.client.takeDown({ reportId: REPORT_ID, expectedTargetRevision: 2 }, session.credential.sessionToken, mutation)
  await settle()
  const resolveCall = fake.calls.at(-1)!
  assert.equal(resolveCall.method, 'POST')
  assert.equal(resolveCall.url, `${ROOT}/reports/${REPORT_ID}/resolution`)
  assert.equal(resolveCall.header['Idempotency-Key'], mutation.requestId)
  assert.deepEqual(JSON.parse(new TextDecoder().decode(resolveCall.data!)), { expectedTargetRevision: 2 })
  resolveCall.reply(200, { reportId: REPORT_ID, state: 'processed', outcome: 'takenDown', processedAtMs: 2 })
  assert.deepEqual(await resolved, { reportId: REPORT_ID, state: 'processed', outcome: 'takenDown', processedAtMs: 2 })
})

test('出口白名单精确到方法、路径、查询与正文键', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const community = built.session.community!
  assert.equal(built.session.confirmGuest(community.current()), true)
  await signIn(fake, built)
  const session = community.current()
  assert.equal(session.kind, 'member')

  const request = (path: string, method: 'GET' | 'POST' = 'GET', body?: Record<string, string | number>) => ({
    url: `${ROOT}${path}`,
    method,
    headers: {
      'Cache-Control': 'no-store',
      ...(method === 'POST' ? { 'Content-Type': 'application/json', 'Idempotency-Key': 'k', 'X-Mutation-Started-At-Ms': '1' } : {}),
    },
    ...(body ? { body } : {}),
    cache: 'no-store' as const,
    redirect: 'error' as const,
    retries: 0 as const,
    credentials: 'omit' as const,
  })

  // 允许的四条举报路径。
  for (const [path, method, body] of [
    ['/reports?limit=20', 'GET', undefined],
    [`/reports/${REPORT_ID}`, 'GET', undefined],
    ['/reports', 'POST', { targetType: 'post', targetId: REPORT_ID, reason: 'spam' }],
    [`/reports/${REPORT_ID}/resolution`, 'POST', { expectedTargetRevision: 1 }],
  ] as const) {
    const task = community.requestOnce(session, request(path, method, body as never))
    await settle()
    fake.calls.at(-1)!.reply(200, method === 'GET' ? { items: [], nextCursor: null, asOfMs: 1 } : { reportId: REPORT_ID, state: 'processed', outcome: 'takenDown', processedAtMs: 1 })
    assert.equal((await task.result).status, 200, `${method} ${path}`)
  }

  // 查询键合法但取值不合法时不在这里拦：取值属服务端职责，请求照发并由 422 决定。
  const forwarded = community.requestOnce(session, request('/reports?state=unknown'))
  await settle()
  assert.equal(fake.calls.at(-1)!.url, `${ROOT}/reports?state=unknown`)
  fake.calls.at(-1)!.reply(422, { code: 'invalid_input', message: 'provider text', details: { issues: [{ key: 'state', reason: 'invalid' }] } })
  assert.equal((await forwarded.result).status, 422)

  // 未声明的查询键、额外正文键与未知子路径都不得放出。
  for (const [path, method, body] of [
    ['/reports?extra=1', 'GET', undefined],
    ['/reports?_wx_redirect=manual', 'GET', undefined],
    ['/reports', 'POST', { targetType: 'post', targetId: REPORT_ID, reason: 'spam', extra: 'x' }],
    [`/reports/${REPORT_ID}/resolution`, 'POST', { expectedTargetRevision: 1, extra: 'x' }],
    [`/reports/${REPORT_ID}/extra`, 'GET', undefined],
  ] as const) {
    await assert.rejects(community.requestOnce(session, request(path, method, body as never)).result, undefined, `${method} ${path}`)
  }
})
