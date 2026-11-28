import type { CloudbaseCollections, CloudbaseDatabase, WechatCloud } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import type { IdentityOperation } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 使用项目指定的 Node 内置测试运行器，复用身份契约的执行方式。
import { test } from 'node:test'
import { createCloudbaseBusinessHandler, createCloudbaseIdentityStore } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'

type Collection = Parameters<CloudbaseCollections['collection']>[0]
type Document = { _id: string } & Record<string, unknown>

const appId = 'wx-test-app'
const environmentId = 'test-cloud'
const clientContext = { APPID: appId, ENV: environmentId, SOURCE: 'wx_client', OPENID: 'wechat-account-a' }
const identityHashKey = randomBytes(32)
const environment = { PRECISION_WX_APPID: appId, CLOUDBASE_ENV: environmentId, IDENTITY_HASH_KEY: identityHashKey.toString('base64url') }

function request(op: IdentityOperation, sessionToken?: string) {
  return { v: 1, op, input: {}, ...(sessionToken === undefined ? {} : { sessionToken }) }
}

function fixture() {
  let documents = new Map<string, Document>()
  let revision = 0
  let context: unknown = clientContext
  const dynamicEnvironment = Symbol('DYNAMIC_CURRENT_ENV')
  const calls = { context: 0, init: 0, database: 0, transactions: 0, commits: 0 }
  const hooks: {
    read?: (collection: Collection, inTransaction: boolean) => Promise<{ data: unknown }> | undefined
    afterAdd?: (collection: Collection) => void
    beforeCommit?: () => void
  } = {}

  function collections(records: Map<string, Document>, inTransaction: boolean): CloudbaseCollections {
    return {
      collection(name) {
        return {
          doc(id) {
            const key = `${name}/${id}`
            return {
              async get() {
                return hooks.read?.(name, inTransaction) ?? { data: records.get(key) ?? null }
              },
              async update({ data }) {
                assert.ok(inTransaction)
                const prior = records.get(key)
                if (!prior) {
                  return { stats: { updated: 0 } }
                }
                records.set(key, { ...prior, ...data })
                return { stats: { updated: 1 } }
              },
            }
          },
          async add({ data }) {
            assert.ok(inTransaction)
            const key = `${name}/${data._id}`
            if (records.has(key)) {
              throw Object.assign(new Error('duplicate document'), { code: 'DATABASE_DUPLICATE_WRITE' })
            }
            records.set(key, data)
            hooks.afterAdd?.(name)
            return { _id: data._id }
          },
        }
      },
    }
  }

  const database: CloudbaseDatabase = {
    collection: name => collections(documents, false).collection(name),
    async runTransaction(work, retries) {
      assert.equal(retries, 0)
      calls.transactions++
      const baseRevision = revision
      const snapshot = new Map(documents)
      const result = await work(collections(snapshot, true))
      hooks.beforeCommit?.()
      if (revision !== baseRevision) {
        throw Object.assign(new Error('concurrent commit'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
      }
      documents = snapshot
      revision++
      calls.commits++
      return result
    },
  }

  const cloud: WechatCloud = {
    DYNAMIC_CURRENT_ENV: dynamicEnvironment,
    init(options) {
      assert.deepEqual(options, { env: dynamicEnvironment })
      calls.init++
    },
    database(options) {
      assert.deepEqual(options, { throwOnNotFound: false })
      calls.database++
      return database
    },
    getWXContext() {
      calls.context++
      return context
    },
  }

  return {
    cloud,
    database,
    hooks,
    calls,
    get documents() { return documents },
    setContext(value: unknown) { context = value },
  }
}

test('事件函数每次读取微信身份，业务通过当前环境连接，维护权限随文档变化', async () => {
  const fake = fixture()
  const main = createCloudbaseBusinessHandler(fake.cloud, environment)
  for (const context of [{ ...clientContext, ENV: 'another-environment' }, { ...clientContext, APPID: 'another-app' }, { ...clientContext, SOURCE: 'wx_devtools' }]) {
    fake.setContext(context)
    const result = await main({ ...request('identity.open'), ...clientContext })
    assert.ok(!result.ok)
    assert.equal(result.error.code, 'FORBIDDEN')
  }
  assert.equal(fake.calls.init, 0)

  fake.setContext(clientContext)
  const opened = await main({ ...request('identity.open'), OPENID: 'forged-account' })
  assert.ok(opened.ok && 'sessionToken' in opened.data)
  const { sessionToken, nickname, expiresAtMs } = opened.data
  const user = [...fake.documents.values()].find(document => document.nickname === nickname)
  assert.ok(user)
  const hash = createHash('sha256').update('precision.identity.session.v1\0').update(sessionToken).digest('hex')
  assert.deepEqual(fake.documents.get(`sessions/${hash}`), {
    _id: hash,
    userId: user._id,
    appId,
    environmentId,
    expiresAtMs,
    revokedAtMs: null,
  })
  assert.equal(fake.documents.get(`nickname_claims/${nickname.slice(-6)}`)?.userId, user._id)
  const stored = JSON.stringify([...fake.documents.values()])
  for (const value of [clientContext.OPENID, 'forged-account', sessionToken, environment.IDENTITY_HASH_KEY]) {
    assert.ok(!stored.includes(value))
  }

  fake.setContext({ ...clientContext, OPENID: 'wechat-account-b' })
  const replay = await main({ ...request('identity.session', sessionToken), OPENID: clientContext.OPENID })
  assert.ok(!replay.ok)
  assert.equal(replay.error.code, 'AUTH_REQUIRED')
  fake.setContext(clientContext)
  for (const enabled of [true, false]) {
    fake.documents.set(`maintainers/${user._id}`, { _id: user._id, enabled })
    const result = await main(request('identity.session', sessionToken))
    assert.ok(result.ok)
    assert.deepEqual(result.data, { expiresAtMs, nickname, canModerate: enabled })
  }

  const closed = await Promise.all([main(request('identity.close', sessionToken)), main(request('identity.close', sessionToken))])
  for (const response of closed) {
    assert.ok(response.ok)
    assert.deepEqual(response.data, { closed: true })
  }
  const revoked = await main(request('identity.session', sessionToken))
  assert.ok(!revoked.ok)
  assert.equal(revoked.error.code, 'AUTH_REQUIRED')
  assert.equal(fake.calls.init, 1)
  assert.equal(fake.calls.database, 1)
  assert.equal(fake.calls.context, 10)
})

test('单文档读取只有成功 null 表示缺失，SDK 与文档异常返回脱敏服务错误', async () => {
  const fake = fixture()
  const main = createCloudbaseBusinessHandler(fake.cloud, environment)
  const lookup = request('identity.session', '0'.repeat(64))
  const absent = await main(lookup)
  assert.ok(!absent.ok)
  assert.equal(absent.error.code, 'AUTH_REQUIRED')

  for (const error of [
    { errCode: -502005, errMsg: 'collection does not exist' },
    { errCode: -502003, errMsg: 'permissions denied' },
    { code: 'ETIMEDOUT', message: 'document with _id private-id does not exist' },
  ]) {
    fake.hooks.read = async () => {
      throw error
    }
    for (const event of [lookup, request('identity.open'), request('identity.close', '0'.repeat(64))]) {
      const result = await main(event)
      assert.ok(!result.ok)
      assert.deepEqual(result.error, { code: 'UNAVAILABLE', retryable: true })
    }
  }
  for (const data of [undefined, [], {}, { _id: 'wrong-document', expiresAtMs: 0 }]) {
    fake.hooks.read = async () => ({ data })
    const result = await main(lookup)
    assert.ok(!result.ok)
    assert.deepEqual(result.error, { code: 'UNAVAILABLE', retryable: true })
  }
  assert.equal(fake.documents.size, 0)
})

test('并发事务重读主键，账号、昵称和会话各自唯一', async () => {
  const fake = fixture()
  const store = createCloudbaseIdentityStore(() => fake.database)
  const shortCodes = [0xAB, 0xAB, 0xAB, 0xCD]
  const tokens = [1, 1, 1, 2, 2, 3]
  const identity = createIdentityService({
    store,
    identityHashKey,
    randomBytes(size) {
      const value = (size === 3 ? shortCodes : tokens).shift()
      assert.ok(value !== undefined)
      return Buffer.alloc(size, value)
    },
  })
  const a = { appId, environmentId, openId: 'account-a' }
  const b = { appId, environmentId, openId: 'account-b' }
  const [first, simultaneous] = await Promise.all([identity.open(a), identity.open(a)])
  const other = await identity.open(b)
  assert.ok(first.ok && simultaneous.ok && other.ok)
  assert.equal(first.data.nickname, '测速用户ABABAB')
  assert.equal(simultaneous.data.nickname, first.data.nickname)
  assert.equal(other.data.nickname, '测速用户CDCDCD')
  assert.deepEqual([first, simultaneous, other].map(result => result.data.sessionToken), [1, 2, 3].map(value => Buffer.alloc(32, value).toString('hex')))
  assert.equal(fake.calls.transactions, 4)
  assert.equal(fake.calls.commits, 3)
  assert.equal(fake.documents.size, 7)

  const before = new Map(fake.documents)
  const user = [...before.values()].find(document => document.nickname === first.data.nickname)
  assert.ok(user)
  for (const insert of [
    () => store.transaction(tx => tx.insertUser({ id: user._id, nickname: '覆盖' })),
    () => store.transaction(tx => tx.insertNicknameClaim('ABABAB', '另一账号')),
    async () => {
      const session = [...before.values()].find(document => document.userId === user._id && document.appId === appId)
      assert.ok(session)
      const data = await store.getSession(session._id)
      assert.ok(data)
      return store.transaction(tx => tx.insertSession({ ...data, userId: '另一账号' }))
    },
  ]) {
    await assert.rejects(insert, { code: 'DATABASE_DUPLICATE_WRITE' })
    assert.deepEqual(fake.documents, before)
  }
})

test('失败回滚整批写入，只有已知冲突或回调内 SDK 通用错误才有限重试', async () => {
  const fake = fixture()
  const main = createCloudbaseBusinessHandler(fake.cloud, environment)
  fake.hooks.afterAdd = (collection) => {
    if (collection === 'sessions') {
      throw Object.assign(new Error('private write failure'), { errCode: -502003 })
    }
  }
  const failedWrite = await main(request('identity.open'))
  assert.ok(!failedWrite.ok)
  assert.deepEqual(failedWrite.error, { code: 'UNAVAILABLE', retryable: true })
  assert.equal(fake.documents.size, 0)
  assert.equal(fake.calls.transactions, 1)

  fake.hooks.afterAdd = () => {
    throw Object.assign(new Error('SDK generic error'), { errCode: -501001 })
  }
  const exhausted = await main(request('identity.open'))
  assert.ok(!exhausted.ok)
  assert.deepEqual(exhausted.error, failedWrite.error)
  assert.equal(fake.documents.size, 0)
  assert.equal(fake.calls.transactions, 5)

  fake.hooks.afterAdd = undefined
  fake.hooks.beforeCommit = () => {
    throw Object.assign(new Error('unknown commit status'), { errCode: -501001 })
  }
  const failedCommit = await main(request('identity.open'))
  assert.ok(!failedCommit.ok)
  assert.deepEqual(failedCommit.error, failedWrite.error)
  assert.equal(fake.calls.transactions, 6)
  assert.equal(fake.documents.size, 0)

  fake.hooks.beforeCommit = undefined
  fake.hooks.afterAdd = (collection) => {
    if (collection === 'sessions') {
      fake.hooks.afterAdd = undefined
      throw Object.assign(new Error('wrapped write conflict'), { errCode: -501001 })
    }
  }
  assert.ok((await main(request('identity.open'))).ok)
  assert.equal(fake.calls.transactions, 8)
  assert.equal(fake.calls.commits, 1)
  assert.equal(fake.documents.size, 3)
})

test('配置拒绝空密钥和非规范编码，仅显式允许 DevTools', async () => {
  const fake = fixture()
  for (const key of [undefined, '', ' ', 'short', Buffer.alloc(32).toString('base64url'), `${environment.IDENTITY_HASH_KEY}=`]) {
    assert.throws(() => createCloudbaseBusinessHandler(fake.cloud, { ...environment, IDENTITY_HASH_KEY: key }), /IDENTITY_HASH_KEY/)
  }
  assert.throws(() => createCloudbaseBusinessHandler(fake.cloud, { ...environment, PRECISION_WX_APPID: '', WX_APPID: appId }), /PRECISION_WX_APPID/)
  assert.throws(() => createCloudbaseBusinessHandler(fake.cloud, { ...environment, CLOUDBASE_ENV: '' }), /CLOUDBASE_ENV/)
  assert.throws(() => createCloudbaseBusinessHandler(fake.cloud, { ...environment, ALLOW_WX_DEVTOOLS: '1' }), /ALLOW_WX_DEVTOOLS/)
  const noDynamicEnv = createCloudbaseBusinessHandler({ ...fake.cloud, DYNAMIC_CURRENT_ENV: undefined }, environment)
  const unavailable = await noDynamicEnv(request('identity.open'))
  assert.ok(!unavailable.ok)
  assert.equal(unavailable.error.code, 'UNAVAILABLE')
  assert.equal(fake.calls.init, 0)
  const acceptanceHandler = createCloudbaseBusinessHandler(fake.cloud, { ...environment, ALLOW_WX_DEVTOOLS: 'true' })
  fake.setContext({ ...clientContext, SOURCE: 'wx_devtools,wx_cloud' })
  const indirect = await acceptanceHandler(request('identity.open'))
  assert.ok(!indirect.ok)
  assert.equal(indirect.error.code, 'FORBIDDEN')
  fake.setContext({ ...clientContext, SOURCE: 'wx_devtools' })
  assert.ok((await acceptanceHandler(request('identity.open'))).ok)
})
