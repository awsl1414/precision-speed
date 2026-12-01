import type { HubHttpRequest, HubHttpResponse, HubResult, HubTask } from '../../src/platform/hub/index.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubSessionClient } from '../../src/platform/hub/index.ts'

const target = { origin: 'HTTPS://HUB.example:443/', app: 'precision-speed' }
const base = 'https://hub.example/api/v1/apps/precision-speed'
const firstUser = '3eaa211f-713e-4647-ad6a-ee446c70a041'
const secondUser = '3eaa211f-713e-4647-ad6a-ee446c70a042'
const token = 'A'.repeat(43)
const otherToken = 'B'.repeat(43)
const expires = '2031-01-01T00:00:00.012+00:00'
let codeSequence = 0

function controlled<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  let cancelled = 0
  const result = new Promise<T>((onValue, onError) => {
    resolve = onValue
    reject = onError
  })
  return { task: { result, cancel: () => { cancelled++ } }, resolve, reject, get cancelled() { return cancelled } }
}

function fixture() {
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
  const connect = (configuration = target) => createHubSessionClient(configuration, host, () => now)
  const client = connect()
  return { calls, codes, host, connect, client, expire: () => { now = Date.parse(expires) } }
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
  assert.deepEqual(f.codes, [])
  assert.deepEqual(f.calls, [])
  const task = f.client.loginFromIntent()
  const code = await startCode(f)
  assert.deepEqual(f.calls[0].request, {
    url: `${base}/sessions`, method: 'POST', body: { code },
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    cache: 'no-store', redirect: 'error', retries: 0, credentials: 'omit',
  })
  f.calls[0].response.resolve(issued())
  assert.deepEqual(success(await task.result), { kind: 'signed-in', user: { userId: firstUser } })
  for (const config of [target, { ...target, app: 'other-app' }, { ...target, origin: 'https://other.example' }]) {
    assert.deepEqual(await f.connect(config).getMe().result, fails('signed-out'))
  }
  const read = f.client.getMe()
  assert.deepEqual(f.calls[1].request, {
    url: `${base}/me`, method: 'GET', headers: { 'Authorization': `Bearer ${token}`, 'Cache-Control': 'no-store' },
    cache: 'no-store', redirect: 'error', retries: 0, credentials: 'omit',
  })
  f.calls[1].response.resolve(response(200, { user: { id: firstUser } }))
  assert.deepEqual(success(await read.result), { userId: firstUser })
  const revoke = f.client.revokeCurrent()
  assert.deepEqual(f.calls[2].request, { ...f.calls[1].request, url: `${base}/sessions/current`, method: 'DELETE' })
  f.calls[2].response.resolve(response(204))
  assert.equal(success(await revoke.result), undefined)
  assert.deepEqual(await f.client.getMe().result, fails('signed-out'))
  assert.equal(f.codes.length, 1)
})

test('拒绝非 HTTPS DNS origin、路径逃逸、无效 app 和未装配宿主', async () => {
  const f = fixture()
  const invalidOrigins = [
    'http://hub.example', 'https://hub.example/sub', 'https://hub.example//', 'https://hub.example?',
    'https://hub.example#', 'https://hub.example\\@evil.example', 'https://x@hub.example',
    'https://127.0.0.1', 'https://0x7f.0x1', 'https://127.1', 'https://[::1]', 'https://localhost',
    'https://hub.example:65536', 'https://hub.example:0', 'https://hub.example\n', 'https://hub.example.evil%2f.com',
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
    response(307, undefined, { 'Location': 'https://evil.example' }),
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
    ok: false, error: { kind: 'hub-error', status: 400, code: 'invalid_login_code' },
  })
  assert.equal(f.calls.length, unsafe.length + 1)
})

test('异常取消使实例关闭，不降级到其他宿主或继续发码', async () => {
  let codes = 0
  const hanging = controlled<string>()
  const f = createHubSessionClient(target, {
    requestOnce: () => { throw new Error('unexpected') },
    requestLoginCode(): HubTask<string> {
      codes++
      return { result: hanging.task.result, cancel: () => { throw new Error('cannot abort') } }
    },
  })
  const task = f.loginFromIntent()
  task.cancel()
  assert.deepEqual(await task.result, fails('cancelled'))
  assert.deepEqual(await f.loginFromIntent().result, fails('unavailable'))
  assert.equal(codes, 1)
})
