import type { CommunitySessionPort } from '../../src/features/community/hub-r7-session.ts'
import type { HubCommunityBinding, HubHttpRequest, HubHttpResponse, HubResult, HubTask } from '../../src/platform/hub/index.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubR7Community } from '../../src/features/community/hub-r7-client.ts'
import { createHubSessionClient } from '../../src/platform/hub/index.ts'

const target = { origin: 'HTTPS://HUB.example:443/', app: 'precision-speed' }
const base = 'https://hub.example/api/v1/apps/precision-speed'
const firstUser = '3eaa211f-713e-4647-ad6a-ee446c70a041'
const secondUser = '3eaa211f-713e-4647-ad6a-ee446c70a042'
const token = 'A'.repeat(43)
const otherToken = 'B'.repeat(43)
const expires = '2031-01-01T00:00:00.012+00:00'
// 创建会话必须带规范 `Idempotency-Key`；测试注入固定键，断言出站头。
const SESSION_ACTION_KEY = '11111111-1111-4111-8111-111111111111'
let codeSequence = 0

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
      cancel: () => {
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

function fixture(binding?: HubCommunityBinding) {
  let now = Date.parse(expires) - 60_000
  const codes: ReturnType<typeof controlled<string>>[] = []
  const calls: { request: HubHttpRequest, response: ReturnType<typeof controlled<HubHttpResponse>> }[] = []
  const host = {
    requestLoginCode() {
      const code = controlled<string>()
      codes.push(code)
      return code.task
    },
    requestOnce(request: HubHttpRequest) {
      const response = controlled<HubHttpResponse>()
      calls.push({ request, response })
      return response.task
    },
  }
  const connect = (configuration = target) => createHubSessionClient(configuration, host, () => now, binding, undefined, { create: async () => SESSION_ACTION_KEY })
  const client = connect()
  return {
    calls,
    codes,
    host,
    connect,
    client,
    now: () => now,
    expire: () => {
      now = Date.parse(expires)
    },
  }
}

function response(status: number, body?: unknown, headers?: Record<string, string>): HubHttpResponse {
  return { status, body, headers: { 'X-Request-Id': 'test', 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers } }
}

function issued(userId = firstUser, bearer = token) {
  return response(201, { token: bearer, token_type: 'Bearer', expires_at: expires, user: { id: userId } })
}

function last<T>(items: T[]): T {
  assert.ok(items.length)
  return items[items.length - 1]
}

function success<T>(result: HubResult<T>): T {
  if (result.ok === false) {
    throw new Error(`测试应成功，实际为 ${result.error.kind}`)
  }
  return result.value
}

async function startCode(f: ReturnType<typeof fixture>, code = `fixture-code-${++codeSequence}`) {
  last(f.codes).resolve(code)
  await Promise.resolve()
  await Promise.resolve()
  return code
}

async function login(f: ReturnType<typeof fixture>, reply = issued()) {
  const task = f.client.loginFromIntent()
  await startCode(f)
  last(f.calls).response.resolve(reply)
  return task.result
}

function fails(kind: string) {
  return { ok: false, error: { kind } }
}

test('仅构建正式路由，启动和匿名查询不触发登录，凭据不离开固定 origin/app', async () => {
  const f = fixture()
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  assert.equal(f.codes.length, 0)
  assert.equal(f.calls.length, 0)
  const task = f.client.loginFromIntent()
  const code = await startCode(f)
  assert.deepEqual(f.calls[0].request, {
    url: `${base}/platform/auth/sessions`,
    method: 'POST',
    body: { code },
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Idempotency-Key': SESSION_ACTION_KEY },
    cache: 'no-store',
    redirect: 'error',
    retries: 0,
    credentials: 'omit',
  })
  f.calls[0].response.resolve(issued())
  assert.deepEqual(success(await task.result), { kind: 'signed-in', user: { userId: firstUser } })
  for (const config of [target, { ...target, app: 'other-app' }, { ...target, origin: 'https://other.example' }]) {
    assert.deepEqual(await f.connect(config).getMe().result, fails('signed-out'))
  }
  const read = f.client.getMe()
  assert.deepEqual(f.calls[1].request, {
    url: `${base}/platform/auth/me`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}`, 'Cache-Control': 'no-store' },
    cache: 'no-store',
    redirect: 'error',
    retries: 0,
    credentials: 'omit',
  })
  f.calls[1].response.resolve(response(200, { user: { id: firstUser } }))
  assert.deepEqual(success(await read.result), { userId: firstUser })
  const revoke = f.client.revokeCurrent()
  assert.deepEqual(f.calls[2].request, { ...f.calls[1].request, url: `${base}/platform/auth/sessions/current`, method: 'DELETE' })
  f.calls[2].response.resolve(response(204))
  assert.equal(success(await revoke.result), undefined)
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  assert.equal(f.codes.length, 1)
})

test('拒绝非 HTTPS DNS origin、路径逃逸、无效 app 和未装配宿主', async () => {
  const f = fixture()
  const invalidOrigins = [
    'http://hub.example',
    'https://hub.example/sub',
    'https://hub.example//',
    'https://hub.example?',
    'https://hub.example#',
    'https://hub.example\\@evil.example',
    'https://x@hub.example',
    'https://127.0.0.1',
    'https://0x7f.0x1',
    'https://127.1',
    'https://[::1]',
    'https://localhost',
    'https://hub.example:65536',
    'https://hub.example:0',
    'https://hub.example\n',
    'https://hub.example.evil%2f.com',
  ]
  for (const origin of invalidOrigins) {
    assert.deepEqual(await f.connect({ ...target, origin }).loginFromIntent().result, fails('unavailable'), origin)
  }
  for (const app of ['PS', '../me', 'ps--hub', 'ps\n', '', 'a'.repeat(64)]) {
    assert.deepEqual(await f.connect({ ...target, app }).loginFromIntent().result, fails('unavailable'), app)
  }
  assert.deepEqual(await createHubSessionClient(target).loginFromIntent().result, fails('unavailable'))
  assert.deepEqual(f.codes, [])
  assert.deepEqual(f.calls, [])
})

test('兑换不重放：传输不确定也必须重新登录取新码，其他客户端也不能重发同一码', async () => {
  const f = fixture()
  const task = f.client.loginFromIntent()
  const code = await startCode(f)
  last(f.calls).response.reject(new Error(`${code} sensitive URL`))
  assert.deepEqual(await task.result, fails('transport'))
  const duplicate = f.connect({ ...target, app: 'other-app' }).loginFromIntent()
  await startCode(f, code)
  assert.deepEqual(await duplicate.result, fails('invalid-code'))
  assert.equal(f.calls.length, 1)
  for (const bad of [' bad', 'bad\n', 'bad\u0085', '\uD800', '你'.repeat(86)]) {
    const attempt = f.client.loginFromIntent()
    await startCode(f, bad)
    assert.deepEqual(await attempt.result, fails('invalid-code'))
  }
  assert.equal(f.calls.length, 1)
  assert.equal(success(await login(f)).kind, 'signed-in')
})

test('取消调用宿主取消句柄；迟到的码、令牌、401 和撤销均不能串代', async () => {
  const f = fixture()
  const cancelledCode = f.client.loginFromIntent()
  cancelledCode.cancel()
  cancelledCode.cancel()
  assert.equal(last(f.codes).cancelled, 1)
  assert.deepEqual(await cancelledCode.result, fails('cancelled'))
  await startCode(f)
  assert.equal(f.calls.length, 0)
  const cancelledLogin = f.client.loginFromIntent()
  await startCode(f)
  const lateLogin = last(f.calls).response
  assert.equal(success(await login(f)).kind, 'signed-in')
  assert.equal(lateLogin.cancelled, 1)
  lateLogin.resolve(issued(secondUser, otherToken))
  assert.deepEqual(await cancelledLogin.result, fails('cancelled'))
  const oldMe = f.client.getMe()
  const lateMe = last(f.calls).response
  const revoke = f.client.revokeCurrent()
  const lateRevoke = last(f.calls).response
  assert.equal(lateMe.cancelled, 1)
  assert.equal(success(await login(f, issued(firstUser, otherToken))).kind, 'signed-in')
  assert.equal(lateRevoke.cancelled, 1)
  lateMe.resolve(response(401, { code: 'unauthorized', message: 'denied', details: null }, { 'WWW-Authenticate': 'Bearer' }))
  lateRevoke.resolve(response(204))
  assert.deepEqual(await oldMe.result, fails('cancelled'))
  assert.deepEqual(await revoke.result, fails('cancelled'))
  const read = f.client.getMe()
  assert.equal(last(f.calls).request.headers.Authorization, `Bearer ${otherToken}`)
  last(f.calls).response.resolve(response(200, { user: { id: firstUser } }))
  assert.deepEqual(success(await read.result), { userId: firstUser })
})

test('换号不采用新凭据，确认与客户端和当前登录代绑定；同号只有登录结果', async () => {
  const f = fixture()
  assert.equal(success(await login(f)).kind, 'signed-in')
  assert.equal(success(await login(f, issued(firstUser, otherToken))).kind, 'signed-in')
  const lookup = f.calls.length
  const changed = success(await login(f, issued(secondUser, otherToken)))
  if (changed.kind !== 'confirm-identity') {
    throw new Error('预期换号待确认')
  }
  const { confirmation } = changed
  assert.deepEqual(confirmation, { previousUserId: firstUser, nextUserId: secondUser })
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  assert.equal(f.calls.length, lookup + 1)
  assert.deepEqual(f.connect().confirmIdentity(confirmation), fails('cancelled'))
  assert.deepEqual(f.client.confirmIdentity({ ...confirmation }), fails('cancelled'))
  f.client.invalidate()
  assert.deepEqual(f.client.confirmIdentity(confirmation), fails('cancelled'))
  const next = success(await login(f, issued(secondUser, otherToken)))
  if (next.kind !== 'confirm-identity') {
    throw new Error('预期新的换号确认')
  }
  assert.deepEqual(success(f.client.confirmIdentity(next.confirmation)), { userId: secondUser })
  assert.deepEqual(f.client.confirmIdentity(next.confirmation), fails('cancelled'))
  assert.equal(f.calls.length, lookup + 2)
})

test('待确认令牌到期后不能激活；过期令牌不发起查询或撤销', async () => {
  const f = fixture()
  await login(f)
  const changed = success(await login(f, issued(secondUser, otherToken)))
  if (changed.kind !== 'confirm-identity') {
    throw new Error('预期换号待确认')
  }
  f.expire()
  assert.deepEqual(f.client.confirmIdentity(changed.confirmation), fails('signed-out'))
  assert.deepEqual(await f.client.revokeCurrent().result, fails('signed-out'))
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  const active = fixture()
  await login(active)
  active.expire()
  assert.deepEqual(await active.client.getMe().result, fails('signed-out'))
  assert.deepEqual(await active.client.revokeCurrent().result, fails('signed-out'))
  assert.equal(active.calls.length, 1)
  assert.equal(f.calls.length, 2)
})

test('过期、当前代 401、身份不匹配和撤销失败均不能保留本地授权', async () => {
  for (const reply of [
    response(401, { code: 'unauthorized', message: token, details: null }, { 'WWW-Authenticate': 'Bearer' }),
    response(200, { user: { id: secondUser } }),
    response(200, { user: { id: firstUser } }),
  ]) {
    const f = fixture()
    await login(f)
    const read = f.client.getMe()
    if (reply.status === 200 && (reply.body as { user: { id: string } }).user.id === firstUser) {
      f.expire()
    }
    last(f.calls).response.resolve(reply)
    const result = await read.result
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token))
    assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
    assert.equal(f.calls.length, 2)
  }
  const f = fixture()
  await login(f)
  const revoke = f.client.revokeCurrent()
  last(f.calls).response.reject(new Error(token))
  assert.deepEqual(await revoke.result, fails('transport'))
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  assert.equal(f.calls.length, 2)
})

test('跳转、缓存头或成功包异常不接受，仅暴露已知状态与错误码', async () => {
  const f = fixture()
  const unsafe = [
    response(307, undefined, { Location: 'https://evil.example' }),
    { ...issued(), headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'test' } },
    response(201, { ...issued().body as object, token: 'a\r\nX-Bad: value' }),
    response(201, { ...issued().body as object, expires_at: '2031-02-30T00:00:00Z' }),
    response(400, { code: token, message: 'bad', details: null }),
  ]
  for (const reply of unsafe) {
    assert.deepEqual(await login(f, reply), fails('protocol'))
    assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  }
  assert.deepEqual(await login(f, response(400, { code: 'invalid_login_code', message: token, details: null })), {
    ok: false,
    error: { kind: 'hub-error', status: 400, code: 'invalid_login_code' },
  })
  assert.equal(f.calls.length, unsafe.length + 1)
})

test('异常取消使实例关闭，不降级到其他宿主或继续发码', async () => {
  let codes = 0
  const hanging = controlled<string>()
  const f = createHubSessionClient(target, {
    requestOnce: () => {
      throw new Error('unexpected')
    },
    requestLoginCode(): HubTask<string> {
      codes++
      return {
        result: hanging.task.result,
        cancel: () => {
          throw new Error('cannot abort')
        },
      }
    },
  })
  const task = f.loginFromIntent()
  task.cancel()
  assert.deepEqual(await task.result, fails('cancelled'))
  assert.deepEqual(await f.loginFromIntent().result, fails('unavailable'))
  assert.equal(codes, 1)
})

const binding: HubCommunityBinding = {
  environment: 'synthetic',
  pathPrefix: '/precision-speed/community',
  access: ({ method, path, query, body }) => {
    const queryKeys = query ? query.split('&').map(pair => pair.split('=')[0]) : []
    const page = (...keys: string[]) => queryKeys.every(key => ['limit', 'cursor', ...keys].includes(key))
    const fields = (...keys: string[]) => !!body && Object.keys(body).every(key => keys.includes(key))
    if (method === 'GET') {
      if ((path === '/posts' && page('category'))
        || (/^\/posts\/[^/]+$/.test(path) && !query)
        || (/^\/(?:posts\/[^/]+\/replies|topics\/[^/]+\/posts)$/.test(path) && page())) {
        return 'public'
      }
      if ((path === '/me/posts' && page())
        || (/^\/me\/(?:posts\/[^/]+|drafts\/[^/]+\/submission|context)$/.test(path) && !query)) {
        return 'member'
      }
    }
    if (method === 'POST' && !query) {
      if ((path === '/posts' && fields('draftId', 'category', 'title', 'body'))
        || (/^\/posts\/[^/]+\/revisions$/.test(path) && fields('mode', 'expectedRevision', 'category', 'title', 'body'))
        || (/^\/posts\/[^/]+\/replies$/.test(path) && fields('body'))) {
        return 'member'
      }
    }
    if (method === 'DELETE' && ((/^\/posts\/[^/]+$/.test(path) && /^expectedRevision=[1-9]\d*(?:&unpublishedOnly=true)?$/.test(query))
      || (/^\/replies\/[^/]+$/.test(path) && !query))) {
      return 'member'
    }
  },
}
const root = `${base}${binding.pathPrefix}`
const readRequest: HubHttpRequest = {
  url: `${root}/posts?limit=20`,
  method: 'GET',
  headers: { 'Cache-Control': 'no-store' },
  cache: 'no-store',
  redirect: 'error',
  retries: 0,
  credentials: 'omit',
}

function composition() {
  const f = fixture(binding)
  const port: CommunitySessionPort | undefined = f.client.community
  assert.ok(port)
  const options = { ...target, environment: binding.environment, session: port, now: f.now }
  return { ...f, port, options, r7: createHubR7Community(options) }
}

test('启动闭锁；只有明确的无会话决策才允许 R7 游客，与失效状态分离', async () => {
  const f = composition()
  const initial = f.port.current()
  assert.equal(initial.kind, 'unavailable')
  assert.equal((await f.r7.list().result).ok, false)
  assert.equal(f.calls.length, 0)
  assert.equal(f.codes.length, 0)
  // 快照引用不再参与判定：调用方刚读过快照，二次校验只会让确认静默失败。
  assert.deepEqual(f.client.confirmGuest(), { ok: true })
  // 已经是目标状态：不重复确认，并给出可区分的原因而不是一句 false。
  assert.deepEqual(f.client.confirmGuest(), { ok: false, reason: 'already-set' })
  const guest = f.port.current()
  assert.equal(guest.kind, 'guest')
  const task = f.r7.list()
  assert.deepEqual(last(f.calls).request, readRequest)
  last(f.calls).response.resolve(response(200, { items: [], nextCursor: null, asOfMs: f.now() }))
  assert.deepEqual(await task.result, { ok: true, value: { items: [], nextCursor: null, asOfMs: f.now() } })
  await assert.rejects(f.port.requestOnce(guest, { ...readRequest, url: `${root}/me/context` }).result)
  assert.equal(f.calls.length, 1)
  f.client.invalidate()
  assert.equal(f.port.current().kind, 'unavailable')
  await assert.rejects(f.port.requestOnce(guest, readRequest).result)
})

test('R7 本人读写与 B2 话题帖同代出站，只有 B6 添加唯一授权头，无隐式补发', async () => {
  const f = composition()
  assert.equal(success(await login(f)).kind, 'signed-in')
  const member = f.port.current()
  assert.deepEqual(member, { kind: 'member', generation: member.generation, userId: firstUser })
  const context = f.r7.context()
  assert.deepEqual(last(f.calls).request, { ...readRequest, url: `${root}/me/context`, headers: { ...readRequest.headers, Authorization: `Bearer ${token}` } })
  last(f.calls).response.resolve(response(200, { nickname: null, canModerate: false }))
  assert.equal((await context.result).ok, true)
  const draft = { draftId: '草稿 /?', category: 'networkExperience', title: '标题', body: '正文' } as const
  const action = f.r7.prepareFirstPost(draft, { key: 'one-action', startedAtMs: f.now() })
  assert.ok(action.ok)
  assert.equal(f.calls.length, 2)
  const submission = f.r7.confirm(action.value)
  assert.deepEqual(last(f.calls).request, {
    ...readRequest,
    method: 'POST',
    url: `${root}/posts`,
    body: draft,
    headers: { ...readRequest.headers, 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'one-action' },
  })
  last(f.calls).response.resolve(response(201, { postId: 'p1', revision: 1, submittedAtMs: f.now(), state: 'published', publishedAtMs: f.now() }))
  assert.equal((await submission.result).attribution, 'confirmed')
  const topic = f.port.requestOnce(member, { ...readRequest, url: `${root}/topics/t-a/posts?limit=20` })
  assert.equal(last(f.calls).request.headers.Authorization, `Bearer ${token}`)
  last(f.calls).response.resolve(response(200, { items: [], nextCursor: null, asOfMs: f.now(), topic: { topicId: 't-a', name: '宽带', publicPostCount: 0 } }))
  assert.equal((await topic.result).status, 200)
  const replies = f.r7.replies('p /?#')
  assert.equal(last(f.calls).request.url, `${root}/posts/p%20%2F%3F%23/replies?limit=20`)
  last(f.calls).response.reject(new Error(`sensitive ${token}`))
  assert.deepEqual(await replies.result, { ok: false, error: { code: 'UNAVAILABLE', retryable: true } })
  assert.equal(f.calls.length, 5)
  assert.equal(f.codes.length, 1)
})

test('配置、异实例代次、路径、方法、查询、正文和敏感头不能扩张受限请求范围', async () => {
  const f = composition()
  const other = composition()
  assert.equal(success(await login(f)).kind, 'signed-in')
  assert.equal(success(await login(other)).kind, 'signed-in')
  const member = f.port.current()
  await assert.rejects(f.port.requestOnce(other.port.current(), readRequest).result)
  for (const override of [{ environment: 'other' }, { app: 'other-app' }, { origin: 'https://else.example' }]) {
    const blocked = createHubR7Community({ ...f.options, ...override })
    assert.equal((await blocked.list().result).ok, false)
    blocked.dispose()
  }
  const urls = [
    `${root.replace('hub.example', 'evil.example')}/posts`,
    `${root.replace('/apps/precision-speed', '/apps/other-app')}/posts`,
    `${base}/me`,
    `${base}/community/posts`,
    `${root}-alias/posts`,
    `${root}/topics?query=x`,
    `${root}/me/drafts/d/image-reservations`,
    `${root}/posts?environment=other`,
    `${root}/posts?limit=1&limit=2`,
    `${root}/posts#fragment`,
    `${root}/posts/%2e%2e`,
    `${root}/posts/%252E%252E`,
    `${root}/posts/a%2F..%2Fb`,
    `${root}/posts/a%5Cb`,
    `${root}/posts//a`,
    `${root}/posts/a\n`,
    `${root}/posts/a%2f`,
  ]
  const writeHeaders = { ...readRequest.headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'k' }
  const rejects: HubHttpRequest[] = [
    ...urls.map(url => ({ ...readRequest, url })),
    ...['authorization', 'Authorization', 'Cookie', 'Proxy-Authorization', 'Host', 'X-Environment'].map(key => ({ ...readRequest, headers: { ...readRequest.headers, [key]: 'foreign' } })),
    { ...readRequest, method: 'POST', url: `${root}/topics/t-a/posts`, headers: writeHeaders, body: { body: 'x' } },
    { ...readRequest, method: 'POST', url: `${root}/posts`, headers: writeHeaders, body: { topics: 'x' } },
    { ...readRequest, body: { body: 'x' } },
    { ...readRequest, redirect: 'follow' } as unknown as HubHttpRequest,
    { ...readRequest, retries: 1 } as unknown as HubHttpRequest,
    { ...readRequest, credentials: 'include' } as unknown as HubHttpRequest,
    { ...readRequest, cache: 'default' } as unknown as HubHttpRequest,
  ]
  for (const request of rejects) {
    await assert.rejects(f.port.requestOnce(member, request).result, { message: 'Hub community request unavailable' })
  }
  assert.equal(f.calls.length, 1)
  assert.equal(f.port.current(), member)
  assert.equal(createHubSessionClient(target, f.host, f.now, { ...binding, pathPrefix: '/me' }).community, undefined)
  assert.equal(createHubSessionClient(target, f.host, f.now, { ...binding, environment: ' ' }).community, undefined)
  const noHost = createHubSessionClient(target, undefined, f.now, binding)
  assert.ok(noHost.community)
  assert.deepEqual(noHost.confirmGuest(), { ok: false, reason: 'unavailable' })
})

test('登录、待确认、换号、退出、宿主未知与过期等号同步隔离在途和迟到回应', async () => {
  const f = composition()
  const views: string[] = []
  const stop = f.port.onChange(() => {
    views.push(f.port.current().kind)
  })
  await login(f)
  const before = f.port.current()
  let oldTermination = 0
  const old = f.port.requestOnce(before, readRequest, () => {
    oldTermination++
  })
  const late = last(f.calls).response
  const old404 = f.r7.post('p')
  const late404 = last(f.calls).response
  const swap = f.client.loginFromIntent()
  assert.equal(f.port.current().kind, 'unavailable')
  assert.equal(views.at(-1), 'unavailable')
  assert.equal(late.cancelled, 1)
  old.cancel()
  assert.equal(late.cancelled, 1)
  await assert.rejects(old.result)
  assert.equal(late404.cancelled, 1)
  assert.deepEqual(await old404.result, { ok: false, error: { code: 'SESSION_CHANGED', retryable: false } })
  await startCode(f)
  last(f.calls).response.resolve(issued(secondUser, otherToken))
  const changed = success(await swap.result)
  assert.equal(changed.kind, 'confirm-identity')
  assert.equal(f.port.current().kind, 'unavailable')
  success(f.client.confirmIdentity(changed.confirmation))
  const fresh = f.port.current()
  assert.deepEqual(fresh, { kind: 'member', generation: fresh.generation, userId: secondUser })
  assert.ok(fresh.generation > before.generation)
  late.resolve(response(401, { code: 'unauthorized', message: 'old', details: null }, { 'WWW-Authenticate': 'Bearer' }))
  late404.resolve(response(404, { code: 'not_found', message: 'old', details: null }))
  await Promise.resolve()
  assert.equal(oldTermination, 0)
  assert.equal(f.port.current(), fresh)
  const revoke = f.client.revokeCurrent()
  assert.equal(f.port.current().kind, 'unavailable')
  assert.equal(last(f.calls).request.url, `${base}/platform/auth/sessions/current`)
  last(f.calls).response.resolve(response(204))
  success(await revoke.result)
  await login(f, issued(secondUser, otherToken))
  const expired = f.port.requestOnce(f.port.current(), readRequest)
  const lateSuccess = last(f.calls).response
  f.expire()
  assert.equal(f.port.current().kind, 'unavailable')
  assert.equal(views.at(-1), 'unavailable')
  assert.equal(lateSuccess.cancelled, 1)
  lateSuccess.resolve(response(200))
  await assert.rejects(expired.result)
  stop()
  const count = views.length
  f.client.invalidate()
  assert.equal(views.length, count)
  assert.equal(f.port.current().kind, 'unavailable')
})

test('当前 401 才清成员代，404 和依赖故障不重试、不转游客；取消异常关停', async () => {
  const f = composition()
  await login(f)
  const member = f.port.current()
  for (const [status, code, expected] of [[404, 'not_found', 'NOT_FOUND'], [503, 'service_unavailable', 'UNAVAILABLE']] as const) {
    const task = f.r7.post('p')
    last(f.calls).response.resolve(response(status, { code, message: 'failure', details: null }))
    const result = await task.result
    assert.equal(result.ok, false)
    assert.equal(result.error.code, expected)
    assert.equal(f.port.current(), member)
  }
  assert.equal(f.calls.length, 3)
  const sibling = f.r7.list()
  const pending = last(f.calls).response
  const unauthorized = f.r7.context()
  const origin = last(f.calls).response
  const notified: { kind: string, siblingCancels: number, originCancels: number }[] = []
  f.r7.onSessionChange(() => {
    notified.push({ kind: f.port.current().kind, siblingCancels: pending.cancelled, originCancels: origin.cancelled })
  })
  origin.resolve(response(401, { code: 'unauthorized', message: token, details: null }, { 'WWW-Authenticate': 'Bearer' }))
  assert.deepEqual(await unauthorized.result, { ok: false, error: { code: 'AUTH_REQUIRED', status: 401, retryable: false } })
  assert.deepEqual(notified, [{ kind: 'unavailable', siblingCancels: 1, originCancels: 0 }])
  assert.equal(f.port.current().kind, 'unavailable')
  assert.deepEqual(await sibling.result, { ok: false, error: { code: 'SESSION_CHANGED', retryable: false } })
  const count = f.calls.length
  assert.equal((await f.r7.list().result).ok, false)
  assert.equal(f.calls.length, count)
  assert.equal(f.client.confirmGuest().ok, true)
  const guest = f.port.current()
  await assert.rejects(f.port.requestOnce(member, readRequest).result)
  assert.equal(f.port.current(), guest)
  const hung = controlled<HubHttpResponse>()
  const closed = createHubSessionClient(target, {
    requestLoginCode: f.host.requestLoginCode,
    requestOnce: () => ({
      result: hung.task.result,
      cancel: () => {
        throw new Error(token)
      },
    }),
  }, f.now, binding)
  assert.ok(closed.community)
  assert.equal(closed.confirmGuest().ok, true)
  const request = closed.community.requestOnce(closed.community.current(), readRequest)
  request.cancel()
  assert.equal(closed.community.current().kind, 'unavailable')
  assert.deepEqual(closed.confirmGuest(), { ok: false, reason: 'unavailable' })
  hung.reject(new Error(token))
  await assert.rejects(request.result, { message: 'Hub community request unavailable' })
})

test('坏 401 同样闭锁，但错误挑战、响应头和 JSON 不得归因为 AUTH_REQUIRED', async () => {
  const valid = { code: 'unauthorized', message: token, details: null }
  const challenge = { 'WWW-Authenticate': 'bEaReR' }
  const malformed = [
    response(401, valid),
    response(401, valid, { ...challenge, 'www-authenticate': 'Bearer' }),
    response(401, valid, { 'WWW-Authenticate': 'Bearer, Bearer' }),
    response(401, valid, { ...challenge, 'Content-Type': 'text/html' }),
    response(401, valid, { ...challenge, 'Cache-Control': 'public' }),
    response(401, valid, { ...challenge, 'X-Request-Id': ' ' }),
    response(401, '{invalid JSON', challenge),
    response(401, { ...valid, extra: token }, challenge),
    response(401, { ...valid, details: {} }, challenge),
    response(401, { ...valid, code: 'not_found' }, challenge),
  ]
  for (const reply of malformed) {
    const f = composition()
    await login(f)
    const task = f.r7.context()
    last(f.calls).response.resolve(reply)
    assert.deepEqual(await task.result, { ok: false, error: { code: 'PROTOCOL', retryable: false } })
    assert.equal(f.port.current().kind, 'unavailable')
    assert.equal(f.calls.length, 2)
  }
})

test('写请求的合法 401 保留原动作待查，不补发或泄露服务正文', async () => {
  const f = composition()
  await login(f)
  const prepared = f.r7.prepareReply('p', { body: '回复' }, { key: 'reply-one', startedAtMs: f.now() })
  assert.ok(prepared.ok)
  const writing = f.r7.confirm(prepared.value)
  const origin = last(f.calls).response
  origin.resolve(response(401, { code: 'unauthorized', message: token, details: null }, { 'WWW-Authenticate': 'bEaReR' }))
  assert.deepEqual(await writing.result, { attribution: 'unknown', error: { code: 'AUTH_REQUIRED', status: 401, retryable: false } })
  assert.equal(origin.cancelled, 0)
  assert.equal(f.port.current().kind, 'unavailable')
  assert.equal(f.calls.length, 2)
})

test('B2 同形 GET 终止回调仅收脱敏归因；先关授权再回调，通知和后续请求不可绕过', async () => {
  const f = composition()
  assert.equal(f.client.confirmGuest().ok, true)
  const guest = f.port.current()
  const events: unknown[] = []
  f.port.onChange(() => {
    events.push('change')
  })
  let blocked: Promise<HubHttpResponse> | undefined
  const topic = f.port.requestOnce(guest, { ...readRequest, url: `${root}/topics/t-a/posts` }, (reason) => {
    events.push(reason, f.port.current().kind, f.client.confirmGuest())
    blocked = f.port.requestOnce(guest, readRequest).result
  })
  assert.equal('Authorization' in last(f.calls).request.headers, false)
  last(f.calls).response.resolve(response(401, { code: 'unauthorized', message: token, details: null }, { 'WWW-Authenticate': 'Bearer' }))
  await assert.rejects(topic.result, { message: 'Hub community request unavailable' })
  // 删掉 `transitioning` 门禁后，从转换回调里重入 `confirmGuest` 会被接受并当场改写快照：
  // 回调拿到的 `unavailable` 是本次转换产出的那一份，随后的游客确认又把它换成了 `guest`。
  // 本仓库没有任何 onChange/onTermination 订阅方重入 `confirmGuest`（唯一两处调用都在页面与上报的同步链上），
  // 所以这个重入是测试探针，不是生产路径；保留这条断言是为了把这个不变量写下来。
  assert.deepEqual(events, ['unauthorized', 'unavailable', { ok: true }, 'change'])
  assert.equal(f.port.current().kind, 'guest')
  assert.ok(blocked)
  await assert.rejects(blocked)
  assert.equal(f.calls.length, 1)
})

test('范围回调改变会话时不出站；宿主启动中失效仍对原任务仅取消一次', async () => {
  let invalidate = () => {}
  const f = fixture({
    ...binding,
    access: () => {
      invalidate()
      return 'public'
    },
  })
  const port = f.client.community
  assert.ok(port)
  invalidate = f.client.invalidate
  assert.equal(f.client.confirmGuest().ok, true)
  await assert.rejects(port.requestOnce(port.current(), readRequest).result)
  assert.equal(f.calls.length, 0)
  assert.equal(port.current().kind, 'unavailable')

  const late = controlled<HubHttpResponse>()
  const client = createHubSessionClient(target, {
    requestLoginCode: f.host.requestLoginCode,
    requestOnce: () => {
      client.invalidate()
      return late.task
    },
  }, f.now, binding)
  assert.ok(client.community)
  assert.equal(client.confirmGuest().ok, true)
  const request = client.community.requestOnce(client.community.current(), readRequest)
  request.cancel()
  request.cancel()
  assert.equal(late.cancelled, 1)
  late.resolve(response(200))
  await assert.rejects(request.result)
})

test('有其它请求在途时游客确认仍成功：时序状态不构成拒绝理由', async () => {
  const f = composition()
  const swap = f.client.loginFromIntent()
  assert.equal(f.port.current().kind, 'unavailable')
  // 删掉的 `active.size` / `transitioning` 门禁曾让这一句返回 false，本轮成绩因此静默只存本机。
  assert.deepEqual(f.client.confirmGuest(), { ok: true })
  assert.equal(f.port.current().kind, 'guest')
  // 在途登录按 `transition` 的既有语义被取消；这是确认成功的代价，不是确认被拒。
  assert.deepEqual(await swap.result, { ok: false, error: { kind: 'cancelled' } })
})

test('登录确认在途时游客确认仍成功，代价是清掉待确认的换号会话', async () => {
  const f = composition()
  await login(f)
  const swap = f.client.loginFromIntent()
  await startCode(f)
  last(f.calls).response.resolve(issued(secondUser, otherToken))
  const changed = success(await swap.result)
  assert.equal(changed.kind, 'confirm-identity')
  assert.equal(f.port.current().kind, 'unavailable')

  // 删掉的 `pending` 门禁曾让这一句返回 false；现在确认成功，换号待确认随之作废。
  assert.deepEqual(f.client.confirmGuest(), { ok: true })
  assert.equal(f.port.current().kind, 'guest')
  assert.deepEqual(f.client.confirmIdentity(changed.confirmation), { ok: false, error: { kind: 'cancelled' } })
})

test('功能不可用时游客确认给出可分类的原因，而不是一句 false', () => {
  const f = fixture(binding)
  const noHost = createHubSessionClient(target, undefined, f.now, binding)
  assert.deepEqual(noHost.confirmGuest(), { ok: false, reason: 'unavailable' })
  // 没有社区装配：上报功能不存在。
  const noCommunity = createHubSessionClient(target, f.host, f.now)
  assert.deepEqual(noCommunity.confirmGuest(), { ok: false, reason: 'no-community' })
})
