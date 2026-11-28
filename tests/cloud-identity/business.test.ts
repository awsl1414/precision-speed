import type { BusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import type { IdentityServiceOptions, IdentityStore, IdentityTransaction } from '../../server/modules/identity/index.ts'
import type { CloudErrorCode, IdentityOpenData, IdentityRequestV1, IdentitySessionData } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 使用项目指定 Node 版本的内置测试运行器，避免引入仅用于契约校验的依赖。
import { test } from 'node:test'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { createMemoryIdentityStore } from '../../server/modules/identity/memory.ts'

const appId = 'wx-test-app'
const environmentId = 'test-cloud'
const openId = 'wechat-account-a'
const clientContext = { APPID: appId, ENV: environmentId, SOURCE: 'wx_client', OPENID: openId }
const trustedContext = { appId, environmentId, openId }
const identityHashKey = new Uint8Array(32).fill(123)
const startMs = 1_800_000_000_000
const sevenDaysMs = 604_800_000
const openRequest = { v: 1, op: 'identity.open', input: {} } satisfies IdentityRequestV1<'identity.open'>

function sessionRequest(sessionToken: string): IdentityRequestV1<'identity.session'> {
  return { v: 1, op: 'identity.session', input: {}, sessionToken }
}

function closeRequest(sessionToken: string): IdentityRequestV1<'identity.close'> {
  return { v: 1, op: 'identity.close', input: {}, sessionToken }
}

function fixture(options: {
  allowDevTools?: boolean
  randomBytes?: IdentityServiceOptions['randomBytes']
  store?: IdentityStore
} = {}) {
  let context: unknown = clientContext
  let timeMs = startMs
  const now = () => timeMs
  const store = options.store ?? createMemoryIdentityStore()
  const identity = createIdentityService({ store, identityHashKey, now, randomBytes: options.randomBytes })
  const handler = createBusinessHandler({
    appId,
    environmentId,
    allowDevTools: options.allowDevTools,
    readWechatContext: () => context,
    identity,
    now,
  })
  return {
    handler,
    identity,
    store,
    setContext(value: unknown) { context = value },
    setTime(value: number) { timeMs = value },
  }
}

async function open(handler: BusinessHandler): Promise<IdentityOpenData> {
  const response = await handler(openRequest)
  assert.ok(response.ok)
  assert.ok('sessionToken' in response.data)
  return response.data
}

async function readSession(handler: BusinessHandler, sessionToken: string): Promise<IdentitySessionData> {
  const response = await handler(sessionRequest(sessionToken))
  assert.ok(response.ok)
  assert.ok('expiresAtMs' in response.data)
  return response.data
}

async function assertFailure(handler: BusinessHandler, request: unknown, code: CloudErrorCode) {
  const response = await handler(request)
  assert.ok(!response.ok)
  assert.equal(response.error.code, code)
  assert.equal(response.error.retryable, code === 'UNAVAILABLE')
  assert.match(response.requestId, /^[0-9a-f-]{36}$/)
  assert.ok(Number.isSafeInteger(response.serverTimeMs))
  assert.deepEqual(Object.keys(response).sort(), ['error', 'ok', 'requestId', 'serverTimeMs'])
  return response
}

function byteSequence(values: Record<number, number[]>) {
  return (size: number) => {
    const value = values[size]?.shift()
    assert.ok(value !== undefined, `缺少 ${size} 字节的随机测试值`)
    return new Uint8Array(size).fill(value)
  }
}

test('登录使用可信账号并返回固定 V1 字段、独立诊断号和七天会话', async () => {
  const { handler, store } = fixture()
  const response = await handler({
    ...openRequest,
    OPENID: 'untrusted-account',
    userInfo: { openId: 'also-untrusted' },
    mutation: { requestId: 'client-mutation-id', startedAtMs: startMs },
  })
  assert.ok(response.ok)
  assert.ok('sessionToken' in response.data)
  const { sessionToken, nickname, expiresAtMs } = response.data
  assert.match(sessionToken, /^[0-9a-f]{64}$/)
  assert.match(nickname, /^测速用户[0-9A-F]{6}$/)
  assert.equal(expiresAtMs, startMs + sevenDaysMs)
  assert.match(response.requestId, /^[0-9a-f-]{36}$/)
  assert.notEqual(response.requestId, 'client-mutation-id')
  assert.equal(response.serverTimeMs, startMs)
  assert.deepEqual(Object.keys(response.data).sort(), ['canModerate', 'expiresAtMs', 'nickname', 'sessionToken'])
  assert.equal(response.data.canModerate, false)

  const tokenHash = createHash('sha256').update('precision.identity.session.v1\0').update(sessionToken).digest('hex')
  const userId = createHmac('sha256', identityHashKey).update(JSON.stringify(['precision.identity.user.v1', appId, openId])).digest('hex')
  assert.equal(await store.getSession(sessionToken), null)
  assert.deepEqual(await store.getSession(tokenHash), { tokenHash, userId, appId, environmentId, expiresAtMs, revokedAtMs: null })
  assert.deepEqual(await store.getUser(userId), { id: userId, nickname })

  const read = await handler(sessionRequest(sessionToken))
  assert.ok(read.ok)
  assert.notEqual(read.requestId, response.requestId)
  assert.deepEqual(read.data, { expiresAtMs, nickname, canModerate: false })
})

test('入口在解析请求前拒绝缺失、跨环境或间接来源的微信上下文', async () => {
  const { handler, setContext } = fixture()
  const event = {
    get v() {
      return assert.fail('未经信任的请求进入了解析器')
    },
  }
  for (const context of [
    null,
    {},
    { ...clientContext, APPID: 'another-app' },
    { ...clientContext, ENV: 'another-env' },
    { ...clientContext, SOURCE: 'wx_cloud' },
    { ...clientContext, SOURCE: 'wx_client,wx_cloud' },
    { ...clientContext, SOURCE: 'wx_devtools' },
    Object.create(clientContext),
  ]) {
    setContext(context)
    await assertFailure(handler, event, 'FORBIDDEN')
    await assertFailure(handler, { ...openRequest, ...clientContext }, 'FORBIDDEN')
  }
  setContext({ ...clientContext, OPENID: undefined })
  await assertFailure(handler, { ...openRequest, ...clientContext }, 'AUTH_REQUIRED')
})

test('仅显式允许的环境接受直达 DevTools 调用', async () => {
  const { handler, setContext } = fixture({ allowDevTools: true })
  setContext({ ...clientContext, SOURCE: 'wx_devtools' })
  const { sessionToken } = await open(handler)
  setContext({ ...clientContext, SOURCE: 'wx_devtools,wx_cloud' })
  await assertFailure(handler, sessionRequest(sessionToken), 'FORBIDDEN')
  setContext({ ...clientContext, ENV: 'another-env', SOURCE: 'wx_devtools' })
  await assertFailure(handler, sessionRequest(sessionToken), 'FORBIDDEN')
  setContext(clientContext)
  await readSession(handler, sessionToken)
})

test('会话拒绝账号、应用和环境重放，用户键在同应用内跨环境保持稳定', async () => {
  const { handler, identity, setContext } = fixture()
  const old = await open(handler)
  setContext({ ...clientContext, OPENID: 'wechat-account-b' })
  await assertFailure(handler, { ...sessionRequest(old.sessionToken), OPENID: openId }, 'AUTH_REQUIRED')
  await assertFailure(handler, closeRequest(old.sessionToken), 'AUTH_REQUIRED')

  for (const [appId, environmentId] of [['different-app', trustedContext.environmentId], [trustedContext.appId, 'different-env']]) {
    const secondary = createBusinessHandler({
      appId,
      environmentId,
      readWechatContext: () => ({ ...clientContext, APPID: appId, ENV: environmentId }),
      identity,
    })
    await assertFailure(secondary, sessionRequest(old.sessionToken), 'AUTH_REQUIRED')
    await assertFailure(secondary, closeRequest(old.sessionToken), 'AUTH_REQUIRED')
    const next = await open(secondary)
    if (appId === trustedContext.appId) {
      assert.equal(next.nickname, old.nickname)
    }
    else {
      assert.notEqual(next.nickname, old.nickname)
    }
  }

  setContext(clientContext)
  await readSession(handler, old.sessionToken)
})

test('服务端七天截止按毫秒判定，缺失、损坏和到期的会话要求登录', async () => {
  const { handler, setTime } = fixture()
  const { sessionToken, expiresAtMs } = await open(handler)
  await assertFailure(handler, { ...openRequest, op: 'identity.session' }, 'AUTH_REQUIRED')
  await assertFailure(handler, sessionRequest('invalid-token'), 'AUTH_REQUIRED')
  await assertFailure(handler, sessionRequest('0'.repeat(64)), 'AUTH_REQUIRED')
  setTime(expiresAtMs - 1)
  assert.equal((await readSession(handler, sessionToken)).expiresAtMs, expiresAtMs)
  setTime(expiresAtMs)
  await assertFailure(handler, sessionRequest(sessionToken), 'AUTH_REQUIRED')
  await assertFailure(handler, closeRequest(sessionToken), 'AUTH_REQUIRED')
  assert.equal((await open(handler)).expiresAtMs, expiresAtMs + sevenDaysMs)
})

test('同一凭证的并发关闭均成功，并且只撤销该凭证', async () => {
  const { handler } = fixture()
  const [first, second] = await Promise.all([open(handler), open(handler)])
  assert.equal(first.nickname, second.nickname)
  assert.notEqual(first.sessionToken, second.sessionToken)
  const request = closeRequest(first.sessionToken)
  for (const response of await Promise.all([handler(request), handler(request)])) {
    assert.ok(response.ok)
    assert.deepEqual(response.data, { closed: true })
  }
  await assertFailure(handler, sessionRequest(first.sessionToken), 'AUTH_REQUIRED')
  await assertFailure(handler, closeRequest('unknown-token'), 'AUTH_REQUIRED')
  await readSession(handler, second.sessionToken)
})

test('授权与去权立即改变会话投影和维护权限判定', async () => {
  const store = createMemoryIdentityStore()
  const { handler, identity } = fixture({ store })
  const { sessionToken } = await open(handler)
  const actor = await identity.authenticate(trustedContext, sessionToken)
  assert.ok(actor.ok)
  assert.deepEqual(await identity.requireMaintainer(trustedContext), { ok: false, code: 'AUTH_REQUIRED' })
  assert.deepEqual(await identity.requireMaintainer(trustedContext, sessionToken), { ok: false, code: 'FORBIDDEN' })

  store.setMaintainerEnabled(actor.data.userId, true)
  assert.equal((await open(handler)).canModerate, true)
  assert.equal((await readSession(handler, sessionToken)).canModerate, true)
  assert.ok((await identity.requireMaintainer(trustedContext, sessionToken)).ok)

  store.setMaintainerEnabled(actor.data.userId, false)
  assert.equal((await readSession(handler, sessionToken)).canModerate, false)
  assert.deepEqual(await identity.requireMaintainer(trustedContext, sessionToken), { ok: false, code: 'FORBIDDEN' })
})

test('不同账号遇到昵称或会话碰撞会重试，稳定昵称不会被覆盖', async () => {
  const { handler, setContext } = fixture({ randomBytes: byteSequence({ 3: [0xAB, 0xAB, 0xCD], 32: [1, 1, 2, 3] }) })
  const a = await open(handler)
  setContext({ ...clientContext, OPENID: 'wechat-account-b' })
  const b = await open(handler)
  assert.equal(a.nickname, '测速用户ABABAB')
  assert.equal(b.nickname, '测速用户CDCDCD')
  assert.equal(a.sessionToken, '01'.repeat(32))
  assert.equal(b.sessionToken, '02'.repeat(32))
  setContext(clientContext)
  assert.equal((await open(handler)).nickname, a.nickname)
  assert.equal((await readSession(handler, a.sessionToken)).nickname, a.nickname)
})

test('存储写入失败回滚昵称与用户，SDK 和存储错误不进入响应', async () => {
  const memory = createMemoryIdentityStore()
  let failed = false
  const store: IdentityStore = {
    ...memory,
    transaction: work => memory.transaction((transaction) => {
      const failingTransaction: IdentityTransaction = {
        ...transaction,
        async insertSession(session) {
          await transaction.insertSession(session)
          if (!failed) {
            failed = true
            throw new Error('db secret OpenID, token and connection string')
          }
        },
      }
      return work(failingTransaction)
    }),
  }
  const { handler, identity, setContext } = fixture({ store, randomBytes: byteSequence({ 3: [0xAB, 0xAB], 32: [1, 1] }) })
  assert.deepEqual((await assertFailure(handler, openRequest, 'UNAVAILABLE')).error, { code: 'UNAVAILABLE', retryable: true })
  assert.deepEqual(await identity.authenticate(trustedContext, '01'.repeat(32)), { ok: false, code: 'AUTH_REQUIRED' })
  setContext({ ...clientContext, OPENID: 'wechat-account-b' })
  const next = await open(handler)
  assert.equal(next.nickname, '测速用户ABABAB')
  assert.equal(next.sessionToken, '01'.repeat(32))

  const sdkFailure = createBusinessHandler({
    appId,
    environmentId,
    readWechatContext: async () => { throw new Error('SDK error with sensitive context') },
    identity,
  })
  assert.deepEqual((await assertFailure(sdkFailure, openRequest, 'UNAVAILABLE')).error, { code: 'UNAVAILABLE', retryable: true })
})

test('V1 严格校验结构，未注册操作得到明确且脱敏的错误', async () => {
  const { handler } = fixture()
  await assertFailure(handler, { ...openRequest, v: 2 }, 'UNSUPPORTED_VERSION')
  for (const event of [
    null,
    [],
    { op: 'identity.open', input: {} },
    { ...openRequest, v: '1' },
    { ...openRequest, v: 1.5 },
    { ...openRequest, v: Infinity },
    { ...openRequest, op: '' },
    { ...openRequest, input: [] },
    { ...openRequest, input: new Date() },
    { ...openRequest, input: { openId } },
    { ...openRequest, input: JSON.parse('{"__proto__":{}}') },
    { ...openRequest, secretField: 'secret value' },
    { ...openRequest, sessionToken: 123 },
    { ...openRequest, mutation: { requestId: 'client-id', startedAtMs: '123' } },
    { ...openRequest, mutation: { requestId: 'client-id', startedAtMs: NaN } },
    { ...openRequest, mutation: { requestId: 'client-id', startedAtMs: 1.5 } },
    { ...openRequest, mutation: { requestId: 'client-id', startedAtMs: startMs, extra: true } },
  ]) {
    await assertFailure(handler, event, 'BAD_REQUEST')
  }
  for (const op of ['ranking.list', 'community.unknown', 'constructor', '__proto__']) {
    const { error } = await assertFailure(handler, { ...openRequest, op }, 'BAD_REQUEST')
    assert.deepEqual(error.issues, [{ field: 'op', reason: 'unsupported_operation' }])
  }
})
