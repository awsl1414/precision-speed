import type { CloudFailureV1, CloudRequestV1, CloudSuccessV1 } from '../../shared/cloud/index.ts'
import type { IdentityCredential, IdentitySnapshot } from '../../src/features/identity/index.ts'
import type { WechatCloudHost } from '../../src/platform/wechat/cloud.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud, WechatCloudError } from '../../src/platform/wechat/cloud.ts'

const request = { v: 1, op: 'identity.open', input: {} } as const
const metadata = { requestId: 'request-test', serverTimeMs: 500 }
const identity = { expiresAtMs: 1000, nickname: '测速用户 TEST', canModerate: true }
const openData = { ...identity, sessionToken: 'fixture-token' }
const savedCredential = { sessionToken: openData.sessionToken, expiresAtMs: openData.expiresAtMs }

function success<Data>(data: Data): { result: CloudSuccessV1<Data> } {
  return { result: { ...metadata, ok: true, data } }
}

function failure(code: CloudFailureV1['error']['code'], retryable = false): { result: CloudFailureV1 } {
  return { result: { ...metadata, ok: false, error: { code, retryable } } }
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture(onCall: (request: CloudRequestV1) => unknown = () => success(openData)) {
  let time = 600
  const hostStorage = new Map<string, IdentityCredential>()
  const inits: string[] = []
  const calls: Parameters<NonNullable<WechatCloudHost['cloud']>['callFunction']>[0][] = []
  const host: WechatCloudHost = {
    cloud: {
      init({ env }) { inits.push(env) },
      async callFunction(options) {
        calls.push(options)
        return onCall(options.data.precisionBusinessRequest)
      },
    },
    getStorageSync: key => hostStorage.get(key),
    setStorageSync(key, value) { hostStorage.set(key, value) },
    removeStorageSync(key) { hostStorage.delete(key) },
  }
  const connect = (env = 'local-test') => createWechatCloud({ enabled: true, env }, host)
  const cloud = connect()
  const createClient = (port = cloud) => createIdentityClient(port, () => time)
  const client = createClient()
  function setTime(value: number) {
    time = value
  }
  return { host, hostStorage, inits, calls, cloud, client, connect, createClient, setTime }
}

test('共享块构造身份客户端不读取凭据，首次会话操作才恢复并查证', async () => {
  const f = fixture(() => success(identity))
  let reads = 0
  const client = f.createClient({ ...f.cloud, readCredential: () => {
    reads++
    return savedCredential
  } })
  assert.equal(reads, 0)
  assert.deepEqual(f.calls, [])
  assert.equal((await client.refreshSession()).status, 'valid')
  assert.equal(client.currentCredential()?.sessionToken, savedCredential.sessionToken)
  assert.equal(reads, 1)
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest.op), ['identity.session'])
})

test('云端仅在明确启用且环境有效时初始化，并固定函数名和每次调用环境', async () => {
  const f = fixture()
  for (const cloud of [createWechatCloud(), createWechatCloud({ env: 'test' }, f.host), f.connect('  ')]) {
    await assert.rejects(cloud.request(request), { code: 'UNAVAILABLE', retryable: true, reason: 'not-configured' })
  }
  assert.deepEqual(f.inits, [])
  assert.deepEqual(f.calls, [])
  const response = await f.cloud.request(request)
  assert.ok(response.ok)
  assert.equal(response.data.sessionToken, openData.sessionToken)
  assert.deepEqual(response, success(openData).result)
  await f.cloud.request(request)
  await f.connect('another-test').request(request)
  await f.cloud.request(request)
  assert.deepEqual(f.inits, ['local-test', 'another-test'])
  assert.deepEqual(f.calls, ['local-test', 'local-test', 'another-test', 'local-test'].map(env => ({
    name: 'precision_business',
    config: { env },
    data: { precisionBusinessRequest: request },
  })))
})

test('初始化可重试，未部署或传输异常归一化并隐藏 SDK 原始错误', async () => {
  const f = fixture(() => {
    throw new Error('FUNCTION_NOT_FOUND: internal provider details')
  })
  let initAttempts = 0
  const cloud = createWechatCloud({ enabled: true, env: 'test' }, {
    cloud: {
      init() {
        initAttempts++
        if (initAttempts === 1) {
          throw new Error('init failed')
        }
      },
      callFunction: async options => f.host.cloud?.callFunction(options),
    },
  })
  for (let attempts = 0; attempts < 3; attempts++) {
    await assert.rejects(cloud.request(request), (error: unknown) =>
      error instanceof WechatCloudError
      && error.reason === 'transport'
      && error.code === 'UNAVAILABLE'
      && error.retryable
      && error.message === '微信云服务暂不可用'
      && error.cause === undefined)
  }
  assert.equal(initAttempts, 2)
  assert.equal(f.calls.length, 2)
})

test('严格校验 V1 result 包络、各操作成功字段和业务错误', async () => {
  for (const response of [
    undefined,
    success(openData).result,
    { result: JSON.stringify(success(openData).result) },
    { result: { ...success(openData).result, ok: 'true' } },
    { result: { ...success(openData).result, v: 2 } },
    { result: { ...success(openData).result, requestId: ' ' } },
    { result: { ...success(openData).result, serverTimeMs: 0.5 } },
    success(identity),
    success({ ...openData, sessionToken: '' }),
    success({ ...openData, expiresAtMs: Number.POSITIVE_INFINITY }),
    success({ ...openData, canModerate: 1 }),
    success({ ...openData, openId: 'unexpected' }),
    { result: { ...failure('AUTH_REQUIRED').result, error: { code: 'UNKNOWN', retryable: true } } },
    { result: { ...failure('AUTH_REQUIRED').result, error: { code: 'AUTH_REQUIRED', retryable: 'true' } } },
    { result: { ...failure('BAD_REQUEST').result, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'input', index: -1, reason: 'invalid' }] } } },
  ]) {
    await assert.rejects(fixture(() => response).cloud.request(request), { reason: 'invalid-response', retryable: true })
  }

  const sessionRequest = { v: 1, op: 'identity.session', input: {}, sessionToken: openData.sessionToken } as const
  const closeRequest = { ...sessionRequest, op: 'identity.close' } as const
  await assert.rejects(fixture().cloud.request(sessionRequest), { reason: 'invalid-response' })
  await assert.rejects(fixture(() => success({ closed: false })).cloud.request(closeRequest), { reason: 'invalid-response' })
  assert.deepEqual(await fixture(() => success(identity)).cloud.request(sessionRequest), success(identity).result)
  assert.deepEqual(await fixture(() => success({ closed: true })).cloud.request(closeRequest), success({ closed: true }).result)

  const issue = { field: 'input', reason: 'invalid', index: 0 }
  const badRequest = { ...failure('BAD_REQUEST').result, error: { code: 'BAD_REQUEST', retryable: false, issues: [issue] } }
  assert.deepEqual(await fixture(() => ({ result: badRequest })).cloud.request(request), badRequest)
})

test('环境之间隔离凭据，恢复时通过服务端核实会话后才提供凭据或角色', async () => {
  const f = fixture(() => success(identity))
  f.cloud.writeCredential(savedCredential)
  assert.deepEqual(f.connect().readCredential(), savedCredential)
  assert.equal(f.connect('another-test').readCredential(), null)
  assert.deepEqual([...f.hostStorage.values()], [savedCredential])
  const restored = f.createClient(f.connect())
  assert.deepEqual(restored.currentSession(), { status: 'guest' })
  assert.equal(restored.currentCredential(), null)
  assert.deepEqual(await restored.ensureSession('reply'), { status: 'ready', credential: savedCredential })
  assert.deepEqual(restored.currentSession(), { status: 'valid', identity })
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest), [{ v: 1, op: 'identity.session', input: {}, sessionToken: savedCredential.sessionToken }])
  assert.equal(restored.getSnapshot().prompt, null)
})

test('先提示，用户点击才登录，结束先关弹窗再恢复原操作待确认', async () => {
  const loginResult = deferred<ReturnType<typeof success<typeof openData>>>()
  const f = fixture(() => loginResult.promise)
  const events: string[] = []
  const unsubscribe = f.client.subscribe(({ session, prompt }) => {
    events.push(`${session.status}/${prompt?.status ?? 'closed'}`)
  })
  await f.client.login()
  const original = f.client.ensureSession('publish-score', { resultSaved: true })
  const outcome = original.then((result) => {
    events.push(result.status)
    return result
  })
  assert.deepEqual(await f.client.ensureSession('report'), { status: 'busy' })
  assert.equal(f.client.getSnapshot().prompt?.action, 'publish-score')
  assert.match(f.client.getSnapshot().prompt?.description ?? '', /本次结果已保存/)
  assert.equal(f.calls.length, 0)

  const loggingIn = f.client.login()
  await f.client.login()
  assert.deepEqual(await f.client.ensureSession('publish-score'), { status: 'busy' })
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest), [request])
  assert.equal(f.client.currentCredential(), null)
  loginResult.resolve(success(openData))
  await loggingIn
  assert.deepEqual(await outcome, { status: 'confirm-again' })
  assert.deepEqual(events, ['guest/closed', 'guest/prompt', 'logging-in/logging-in', 'valid/closed', 'confirm-again'])
  const nextConfirmation = f.client.ensureSession('publish-score')
  assert.deepEqual(await f.client.ensureSession('publish-score'), { status: 'busy' })
  assert.deepEqual(await nextConfirmation, { status: 'ready', credential: savedCredential })
  assert.equal(f.calls.length, 1)
  unsubscribe()
})

test('登录失败保留原动作供重试或返回，取消后迟到的登录回包不生效', async () => {
  const late = deferred<ReturnType<typeof success<typeof openData>>>()
  const f = fixture(() => f.calls.length === 1 ? failure('UNAVAILABLE', true) : late.promise)
  const original = f.client.ensureSession('publish-post')
  await Promise.resolve()
  await f.client.login()
  assert.deepEqual(f.client.currentSession(), { status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } })
  assert.equal(f.client.getSnapshot().prompt?.action, 'publish-post')
  assert.match(f.client.getSnapshot().prompt?.description ?? '', /登录完成后会返回草稿，你可以再次确认发布/)
  const retry = f.client.login()
  f.client.cancelLogin()
  assert.deepEqual(await original, { status: 'cancelled' })
  assert.deepEqual(f.client.getSnapshot(), { session: { status: 'guest' }, prompt: null })
  late.resolve(success(openData))
  await retry
  assert.equal(f.cloud.readCredential(), null)
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest), [request, request])
})

test('重试登录成功后仍须再次确认原操作', async () => {
  const f = fixture(() => {
    if (f.calls.length === 1) {
      throw new Error('FUNCTION_NOT_FOUND')
    }
    return success(openData)
  })
  const original = f.client.ensureSession('reply')
  await Promise.resolve()
  await f.client.login()
  assert.equal(f.client.getSnapshot().prompt?.status, 'failed')
  assert.equal(f.client.getSnapshot().prompt?.error?.retryable, true)
  await f.client.login()
  assert.deepEqual(await original, { status: 'confirm-again' })
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest), [request, request])
})

test('游客可稍后登录，空配置提供可重试失败，真实过期保持原动作并清除缓存', async () => {
  const empty = createIdentityClient(createWechatCloud())
  const cancelled = empty.ensureSession('report')
  await Promise.resolve()
  empty.cancelLogin()
  assert.deepEqual(await cancelled, { status: 'cancelled' })
  const unavailable = empty.ensureSession('report')
  await Promise.resolve()
  await empty.login()
  assert.equal(empty.getSnapshot().prompt?.error?.retryable, true)
  empty.cancelLogin()
  assert.deepEqual(await unavailable, { status: 'cancelled' })

  const f = fixture()
  f.cloud.writeCredential(savedCredential)
  const client = f.createClient(f.connect())
  f.setTime(identity.expiresAtMs)
  assert.deepEqual(client.currentSession(), { status: 'expired' })
  assert.equal(f.hostStorage.size, 0)
  const confirmation = client.ensureSession('withdraw-score')
  await Promise.resolve()
  assert.equal(client.getSnapshot().prompt?.action, 'withdraw-score')
  await client.login()
  assert.deepEqual(client.currentSession(), { status: 'failed', error: { code: 'AUTH_REQUIRED', retryable: true } })
  client.cancelLogin()
  assert.deepEqual(await confirmation, { status: 'cancelled' })
  assert.deepEqual(client.currentSession(), { status: 'expired' })
  assert.deepEqual(f.calls.map(call => call.data.precisionBusinessRequest), [request])
})

test('维护确认核对最新服务端角色，刷新合并且跨账号拒绝后回到登录提示', async () => {
  let reply: unknown = success(openData)
  const f = fixture(() => reply)
  const initial = f.client.ensureSession('moderate')
  await Promise.resolve()
  await f.client.login()
  assert.deepEqual(await initial, { status: 'confirm-again' })

  const roleLookup = deferred<ReturnType<typeof success<typeof identity>>>()
  reply = roleLookup.promise
  const refresh = f.client.refreshSession()
  assert.equal(f.client.refreshSession(), refresh)
  const confirm = f.client.ensureSession('moderate')
  assert.deepEqual(await f.client.ensureSession('moderate'), { status: 'busy' })
  roleLookup.resolve(success({ ...identity, canModerate: false }))
  await refresh
  assert.deepEqual(await confirm, { status: 'failed', error: { code: 'FORBIDDEN', retryable: false } })
  assert.equal(f.calls.filter(call => call.data.precisionBusinessRequest.op === 'identity.session').length, 1)
  assert.deepEqual(f.client.currentSession(), { status: 'valid', identity: { ...identity, canModerate: false } })

  reply = failure('AUTH_REQUIRED')
  assert.deepEqual(await f.client.refreshSession(), { status: 'expired' })
  assert.equal(f.cloud.readCredential(), null)
  const access = f.client.ensureSession('moderate')
  await Promise.resolve()
  reply = success({ ...openData, canModerate: false, sessionToken: 'replacement' })
  await f.client.login()
  assert.deepEqual(await access, { status: 'failed', error: { code: 'FORBIDDEN', retryable: false } })
  f.client.invalidateSession(openData.sessionToken)
  assert.equal(f.client.currentCredential()?.sessionToken, 'replacement')
})

test('刷新过程达到截止时间时，迟到响应无法恢复已失效凭据', async () => {
  const lookup = deferred<ReturnType<typeof success<typeof identity>>>()
  const f = fixture(() => lookup.promise)
  f.cloud.writeCredential(savedCredential)
  const client = f.createClient(f.connect())
  const states: IdentitySnapshot[] = []
  client.subscribe(snapshot => states.push(snapshot))
  const checking = client.refreshSession()
  f.setTime(identity.expiresAtMs)
  lookup.resolve(success({ ...identity, expiresAtMs: identity.expiresAtMs + 500 }))
  assert.deepEqual(await checking, { status: 'expired' })
  assert.equal(client.currentCredential(), null)
  assert.deepEqual(states, [
    { session: { status: 'guest' }, prompt: null },
    { session: { status: 'expired' }, prompt: null },
  ])
})
