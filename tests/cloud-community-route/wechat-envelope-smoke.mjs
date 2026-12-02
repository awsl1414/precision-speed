// 前端云客户端已退役（T94）：小程序不再产出带 `cloudRuntime` 的编译包，因此本脚本
// 前端的「旧客户端与新客户端信封对比」无法再生成输入。改用服务端夹具直接发请求之前，
// 不要把它当作可执行验证；`package-smoke.mjs` 的六参数形态已失效。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { createContext, Script } from 'node:vm'
import { hashIdentitySessionToken } from '../../server/modules/identity/index.ts'
import { wechatBusinessRequestField as field } from '../../shared/cloud/wechat.ts'

const fixtureField = 'fixture-unrecognized-platform-key'
const fixtureValue = 'fixture-private-metadata'
const open = { v: 1, op: 'identity.open', input: {} }
const bad = (field, reason) => ({ code: 'BAD_REQUEST', retryable: false, issues: [{ field, reason }] })
const authRequired = { code: 'AUTH_REQUIRED', retryable: false }
const forbidden = { code: 'FORBIDDEN', retryable: false }

function compiledClient(path, send) {
  const calls = []
  const cloudConfig = JSON.parse(readFileSync(new URL('../../server/adapters/cloudbase/cloudbaserc.json', import.meta.url), 'utf8'))
  const env = cloudConfig.envId
  const wx = {
    cloud: {
      init: config => assert.deepEqual(structuredClone(config), { env }),
      async callFunction(options) {
        const { name, config, data } = JSON.parse(JSON.stringify(options))
        assert.equal(name, 'precision_business')
        assert.deepEqual(config, { env })
        calls.push(data)
        return { result: await send(data) }
      },
    },
  }
  const context = createContext({ exports: {}, wx })
  new Script(readFileSync(path, 'utf8'), { filename: path }).runInContext(context)
  const { call, identity, community } = new Script('({ ...cloudRuntime, community: createCommunityClient(cloudRuntime.call) })').runInContext(context)
  return { call: request => call(request, () => true), calls, identity, community }
}

export async function smokeWechatEnvelope({ candidate, deployedPath, oldClientPath, newClientPath, databaseRequest, documents, actions, now }) {
  const deployedRequire = createRequire(resolve(deployedPath, 'index.js'))
  assert.equal(deployedRequire('wx-server-sdk/package.json').version, '4.0.2')
  deployedRequire('@cloudbase/node-sdk/dist/utils/tcbapirequester.js').request = databaseRequest
  const deployed = deployedRequire('./index.js').main
  let server = deployed
  let forwardMetadata = true
  function send(data) {
    return server(forwardMetadata ? { ...data, [fixtureField]: fixtureValue } : data)
  }
  const oldClient = compiledClient(oldClientPath, send)
  const newClient = compiledClient(newClientPath, send)
  const wrapped = (request, extras) => ({ [field]: request, [fixtureField]: fixtureValue, ...extras })
  const expectFailure = async (pending, error) => {
    const result = structuredClone(await pending)
    assert.deepEqual(result, { ok: false, error, requestId: result.requestId, serverTimeMs: now() })
    assert.match(result.requestId, /^[a-f0-9-]{36}$/)
    assert.doesNotMatch(JSON.stringify(result), /fixture-private-metadata|fixture-unrecognized-platform-key/)
  }

  const actionCount = actions.length
  process.env.WX_OPENID = 'fixture-envelope-owner'
  await expectFailure(oldClient.call(open), bad('request', 'unknown_field'))
  assert.deepEqual(oldClient.calls, [open])
  await expectFailure(newClient.call(open), bad('v', 'expected_integer'))
  assert.deepEqual(newClient.calls, [{ [field]: open }])
  assert.equal(actions.length, actionCount)

  server = candidate
  await expectFailure(oldClient.call(open), bad('request', 'unknown_field'))
  forwardMetadata = false
  const legacy = await oldClient.call(open)
  assert.ok(legacy.ok)
  assert.equal((await candidate({ ...open, userInfo: { openId: fixtureValue } })).ok, true)
  delete process.env.WX_OPENID
  const filters = { category: 'broadbandPlan', limit: 1 }
  const legacyPage = await oldClient.community.list(filters)
  forwardMetadata = true
  const page = await newClient.community.list(filters)
  assert.ok(page.items.length > 0)
  assert.ok(page.items.every(item => !Object.hasOwn(item, 'mine')))
  assert.deepEqual(structuredClone(page), structuredClone(legacyPage))
  assert.deepEqual(newClient.calls.at(-1), { [field]: { v: 1, op: 'community.list', input: filters } })
  await expectFailure(candidate(wrapped(open, { OPENID: 'fixture-envelope-owner', userInfo: { openId: 'fixture-envelope-owner' } })), authRequired)

  process.env.WX_OPENID = 'fixture-envelope-owner'
  const pending = newClient.identity.ensureSession('publish-post')
  await Promise.resolve()
  assert.equal(newClient.identity.getSnapshot().prompt?.status, 'prompt')
  await newClient.identity.login()
  assert.equal((await pending).status, 'confirm-again')
  assert.equal(newClient.identity.currentSession().status, 'valid')
  assert.deepEqual(newClient.calls.at(-1), { [field]: open })
  const { sessionToken } = newClient.identity.currentCredential()
  const session = { v: 1, op: 'identity.session', input: {}, sessionToken }
  assert.equal((await newClient.call(session)).ok, true)
  process.env.WX_OPENID = 'fixture-envelope-other'
  await expectFailure(candidate(wrapped(session, { OPENID: 'fixture-envelope-owner' })), authRequired)
  process.env.WX_OPENID = 'fixture-envelope-owner'

  const beforeRejections = actions.length
  let getterReads = 0
  function accessor() {
    getterReads++
    return open
  }
  await expectFailure(candidate(Object.create({ [field]: open })), bad('request', 'expected_object'))
  await expectFailure(candidate(Object.defineProperty({}, field, { get: accessor })), bad(field, 'expected_data_property'))
  await expectFailure(candidate(wrapped(null)), bad('request', 'expected_object'))
  await expectFailure(candidate(wrapped(Object.create(open))), bad('request', 'expected_object'))
  await expectFailure(candidate(wrapped(null, open)), bad('request', 'mixed_envelope'))
  for (const key of ['v', 'op', 'input', 'sessionToken', 'mutation']) {
    await expectFailure(candidate(Object.defineProperty(wrapped(null), key, { get: accessor })), bad('request', 'mixed_envelope'))
    await expectFailure(candidate(wrapped(Object.defineProperty({ ...open }, key, { get: accessor }))), bad(key, 'expected_data_property'))
  }
  await expectFailure(candidate(wrapped({ ...open, [fixtureField]: fixtureValue })), bad('request', 'unknown_field'))
  await expectFailure(candidate(wrapped({ ...open, userInfo: {} })), bad('request', 'unknown_field'))
  await expectFailure(candidate(wrapped({ ...open, input: { extra: 1 } })), bad('input', 'unknown_field'))
  await expectFailure(candidate(wrapped({ ...open, mutation: {} })), bad('mutation', 'invalid_mutation'))
  await expectFailure(candidate(wrapped({ ...open, v: 2 })), { ...bad('v', 'unsupported_version'), code: 'UNSUPPORTED_VERSION' })
  const spoofed = { APPID: process.env.WX_APPID, ENV: process.env.TCB_ENV, SOURCE: process.env.TCB_SOURCE }
  const untrustedEvent = new Proxy(wrapped(open, spoofed), {
    getOwnPropertyDescriptor() {
      assert.fail('读取了未验证调用的业务事件')
    },
  })
  for (const key of ['WX_APPID', 'TCB_ENV', 'TCB_SOURCE']) {
    const value = process.env[key]
    process.env[key] = fixtureValue
    try {
      await expectFailure(candidate(untrustedEvent), forbidden)
    }
    finally {
      process.env[key] = value
    }
  }
  assert.equal(actions.length, beforeRejections)
  const metadata = Object.defineProperty(wrapped(open), fixtureField, { get: accessor })
  assert.equal((await candidate(metadata)).ok, true)
  assert.equal(getterReads, 0)

  const body = { category: 'networkExperience', title: '信封验收', body: '验收正文', draftId: 'envelope-smoke', imageIds: [], topics: [] }
  const mutation = { requestId: 'envelope-smoke', startedAtMs: now() }
  const submit = { v: 1, op: 'community.submitPost', input: body, sessionToken, mutation }
  const submitted = await newClient.call(submit)
  assert.ok(submitted.ok && submitted.data.state === 'published')
  assert.deepEqual(newClient.calls.at(-1), { [field]: submit })
  assert.deepEqual(structuredClone((await newClient.call(submit)).data), structuredClone(submitted.data))
  process.env.WX_OPENID = 'fixture-envelope-other'
  const other = await newClient.call(open)
  assert.ok(other.ok)
  const { postId, revision: expectedRevision } = submitted.data
  const foreignDelete = { v: 1, op: 'community.deletePost', input: { postId, expectedRevision }, sessionToken: other.data.sessionToken, mutation }
  await expectFailure(candidate(wrapped(foreignDelete, { OPENID: 'fixture-envelope-owner' })), { code: 'NOT_FOUND', retryable: false })
  assert.equal((await newClient.community.post({ postId })).postId, postId)
  process.env.WX_OPENID = 'fixture-envelope-owner'
  const moderation = { v: 1, op: 'moderation.reports', input: { state: 'pending', limit: 1 }, sessionToken }
  await expectFailure(candidate(wrapped(moderation, { userInfo: { canModerate: true } })), forbidden)
  const { userId } = documents.get(`sessions/${hashIdentitySessionToken(sessionToken)}`)
  documents.set(`maintainers/${userId}`, { _id: userId, enabled: true })
  assert.equal((await newClient.call(moderation)).ok, true)
  documents.set(`maintainers/${userId}`, { _id: userId, enabled: false })
  await expectFailure(newClient.call(moderation), forbidden)

  forwardMetadata = false
  assert.equal((await oldClient.call(session)).ok, true)
  server = deployed
  assert.equal((await oldClient.call(session)).ok, true)
  await expectFailure(newClient.call(session), bad('v', 'expected_integer'))
  assert.equal((await oldClient.call({ ...session, op: 'identity.close' })).ok, true)
  server = candidate
  await expectFailure(newClient.call(session), authRequired)
  process.stdout.write('compiled WeChat clients and deployed/candidate ZIP envelope matrix passed\n')
}
