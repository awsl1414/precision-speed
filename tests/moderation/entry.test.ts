/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { IdentitySnapshot, IdentityState } from '../../src/features/identity/contracts.ts'
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import { bindModerationEntry, moderationEntryVisible } from '../../src/features/moderation/entry.ts'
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
const encoder = new TextEncoder()
// B6 的一次性码账本是进程级共享的；跨用例必须用不重复的码，否则会被判重复而不发请求。
let codeSequence = 0

function valid(canModerate: boolean): IdentityState {
  return {
    status: 'valid',
    identity: { expiresAtMs: Number.MAX_SAFE_INTEGER, nickname: '合成甲', canModerate },
  }
}

test('只有已确认维护能力的有效会话显示入口', () => {
  assert.equal(moderationEntryVisible(valid(true)), true)
  assert.equal(moderationEntryVisible(valid(false)), false)
  assert.equal(moderationEntryVisible({ status: 'guest' }), false)
  assert.equal(moderationEntryVisible({ status: 'logging-in' }), false)
  assert.equal(moderationEntryVisible({ status: 'expired' }), false)
  assert.equal(moderationEntryVisible({ status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } }), false)
})

test('入口可见性随身份快照发布，只在结论变化时通知并可解绑', () => {
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  let session: IdentityState = { status: 'guest' }
  const identity = {
    subscribe(listener: (snapshot: IdentitySnapshot) => void) {
      listeners.add(listener)
      listener({ session, prompt: null })
      return () => {
        listeners.delete(listener)
      }
    },
  }
  function publish(next: IdentityState) {
    session = next
    for (const listener of [...listeners]) {
      listener({ session, prompt: null })
    }
  }

  const changes: boolean[] = []
  const unbind = bindModerationEntry(identity, visible => changes.push(visible))
  assert.deepEqual(changes, [false], '游客首帧就发布隐藏，页面不必猜默认值')

  publish({ status: 'logging-in' })
  assert.deepEqual(changes, [false], '登录中既不显示也不重复通知')

  publish(valid(false))
  assert.deepEqual(changes, [false], '维护能力为假时保持隐藏')

  publish(valid(true))
  assert.deepEqual(changes, [false, true], '确认维护能力后才显示')

  publish(valid(true))
  assert.deepEqual(changes, [false, true], '结论相同的快照不触发页面更新')

  publish({ status: 'expired' })
  assert.deepEqual(changes, [false, true, false], '会话失效立即收回入口')

  unbind()
  publish(valid(true))
  assert.deepEqual(changes, [false, true, false], '解绑后不再通知')
  assert.equal(listeners.size, 0)
})

interface Recorded {
  readonly url: string
  readonly method: string
  settled: boolean
  reply: (status: number, body?: unknown) => void
}

function fakeRequest() {
  const calls: Recorded[] = []
  const request: WechatRequest = (options) => {
    const call: Recorded = {
      url: options.url,
      method: options.method,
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
  // 登录、身份投影与上下文读取跨多层 Promise；用宏任务让在途请求真正送达宿主替身。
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
    login: () => ({ result: Promise.resolve(`entry-fixture-code-${++codeSequence}`), cancel: () => {} }),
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

/** Hub 身份登录后会读取 `me/context`；返回在途请求，供用例决定何时以何结论回包。 */
async function pendingContext(fake: ReturnType<typeof fakeRequest>) {
  await settle()
  const call = fake.calls.find(item => !item.settled && item.url === `${ROOT}/me/context`)
  assert.ok(call, '登录后必须读取 me/context')
  return call
}

test('Hub 上下文未取到时入口隐藏，取到真实维护权限后才显示', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const identity = createHubCommunityIdentity(built.community)
  const changes: boolean[] = []
  const unbind = bindModerationEntry(identity, visible => changes.push(visible))

  assert.deepEqual(changes, [false], '未登录时不显示入口')

  await signIn(fake, built)
  const context = await pendingContext(fake)
  assert.deepEqual(changes, [false], '登录成功但上下文未落地时仍不显示，避免先亮后灭')

  context.reply(200, { nickname: '合成甲', canModerate: true })
  await settle()
  assert.deepEqual(changes, [false, true], '上下文确认维护权限后才显示')
  assert.equal(identity.context()?.canModerate, true, '前端必须如实读出 canModerate')

  identity.invalidateSession(identity.currentCredential()!.sessionToken)
  await settle()
  assert.deepEqual(changes, [false, true, false], '会话失效后收回入口')
  unbind()
})

test('Hub 上下文报告无维护权限时不显示入口', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const identity = createHubCommunityIdentity(built.community)
  const changes: boolean[] = []
  const unbind = bindModerationEntry(identity, visible => changes.push(visible))

  await signIn(fake, built)
  ;(await pendingContext(fake)).reply(200, { nickname: '合成甲', canModerate: false })
  await settle()

  assert.deepEqual(changes, [false], '没有维护权限的成员看不到入口')
  assert.equal(identity.context()?.canModerate, false)
  unbind()
})
