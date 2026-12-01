/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommunitySources } from '../../src/features/community-author/sources.ts'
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
const ROOT = `${BASE}/precision-speed/community`
const encoder = new TextEncoder()
const decoder = new TextDecoder()
// B6 的一次性码账本是进程级共享的；跨用例必须用不重复的码，否则会被判重复而不发请求。
let codeSequence = 0

interface Recorded {
  readonly url: string
  readonly method: string
  readonly header: Record<string, string>
  readonly data: ArrayBuffer | undefined
  reply: (status: number, body?: unknown) => void
}

function fakeRequest() {
  const calls: Recorded[] = []
  const request: WechatRequest = (options) => {
    calls.push({
      url: options.url,
      method: options.method,
      header: options.header,
      data: options.data,
      reply(status, body) {
        options.success({
          statusCode: status,
          data: body === undefined ? new ArrayBuffer(0) : encoder.encode(JSON.stringify(body)).buffer as ArrayBuffer,
          header: { 'x-request-id': 'fixture', 'cache-control': 'no-store', 'content-type': 'application/json' },
        })
      },
    })
    return { abort() {}, onHeadersReceived() {}, offHeadersReceived() {} }
  }
  return { request, calls }
}

async function settle() {
  // 登录与身份投影跨多层 Promise；用宏任务让在途请求真正送达宿主替身。
  for (let index = 0; index < 4; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function assembly(fake: ReturnType<typeof fakeRequest>) {
  const built = createHubTrustedAssembly({
    trusted: '1',
    origin: ORIGIN,
    app: APP,
    environment: ENVIRONMENT,
    appId: APP_ID,
    maxClockSkewMs: '0',
  }, {
    request: fake.request,
    login: () => ({ result: Promise.resolve(`fixture-code-${++codeSequence}`), cancel: () => {} }),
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

function sourcesFor(built: ReturnType<typeof assembly>) {
  return createCommunitySources({
    community: built.community.client,
    identity: createHubCommunityIdentity(built.community),
    createActionKey: built.community.createActionKey,
  })
}

// 这份断言是迁移的对照基准：旧 cloudRuntime 路径没有 Hub 身份投影，
// 同一“读取昵称与维护能力”的迁移断言在旧路径下不成立；Hub 路径必须通过。
function hubContext(identity: unknown): unknown {
  return typeof identity === 'object' && identity !== null && 'context' in identity
    ? (identity as { context: () => unknown }).context()
    : undefined
}

test('门控关闭时来源层回退旧 cloudRuntime，不装配 Hub', () => {
  const legacy = createCommunitySources(undefined)
  assert.equal(legacy.hub, false)
  // 旧路径的身份没有稳定主体；页面据此继续用旧闭锁，而不是误判已迁移。
  assert.equal(legacy.identity.currentAccount?.(), undefined)
  // 旧路径没有 Hub 上下文投影：迁移断言在此路径下不可成立。
  assert.equal(hubContext(legacy.identity), undefined)
})

test('Hub 身份如实投影昵称与维护能力，且不伪造 canModerate', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const identity = createHubCommunityIdentity(built.community)
  identity.subscribe(() => {})
  await signIn(fake, built)

  const context = fake.calls.at(-1)!
  assert.equal(context.url, `${ROOT}/me/context`)
  context.reply(200, { nickname: '合成甲', canModerate: false })
  await settle()
  assert.equal(hubContext(identity) !== undefined, true)
  const snapshot = identity.getSnapshot()
  assert.equal(snapshot.session.status, 'valid')
  if (snapshot.session.status === 'valid') {
    assert.equal(snapshot.session.identity.nickname, '合成甲')
    assert.equal(snapshot.session.identity.canModerate, false)
  }
})

test('无会话时成员读取返回不可用，且不回落到旧云请求', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = sourcesFor(built)
  assert.equal(sources.hub, true)
  const pending = sources.author.mine({ limit: 20 }, 'hub:0:anonymous')
  const rejection = assert.rejects(pending, error => error instanceof Error && error.message === 'UNAVAILABLE')
  await settle()
  assert.equal(fake.calls.length, 0, '无会话时不得发请求')
  await rejection
})

test('迁移后的写入只经 R7 发送锁定形状，富内容显式拒绝而非剥离', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const identity = createHubCommunityIdentity(built.community)
  identity.subscribe(() => {})
  await signIn(fake, built)
  fake.calls.at(-1)!.reply(200, { nickname: '合成甲', canModerate: false })
  await settle()

  const sources = sourcesFor(built)
  const confirmation = sources.confirmations(() => {})
  const first = confirmation.confirm({ op: 'community.createReply' as const, input: { postId: 'p1', body: '回复' } })
  await settle()
  const call = fake.calls.at(-1)!
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${ROOT}/posts/p1/replies`)
  assert.equal(call.header['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(decoder.decode(call.data!)), { body: '回复' })
  assert.ok(call.header['Idempotency-Key'])
  call.reply(201, { reply: { replyId: 'r1', nickname: '合成甲', body: '回复', publishedAtMs: 1, mine: true }, replyCount: 1 })
  assert.equal((await first).status, 'saved')

  // 富内容不在 R7 内：带图命令显式失败，而不是剥离图片继续发。
  const rich = await confirmation.confirm({ op: 'community.submitPost', input: {
    draftId: 'd1',
    category: 'networkExperience',
    title: '题',
    body: '正文',
    imageIds: ['i1'],
    topics: [],
  } })
  assert.equal(rich.status, 'failed')
  assert.match(rich.status === 'failed' ? rich.message : '', /带图/)
  confirmation.dispose()
})

test('R7 未覆盖的操作不经本来源暴露', () => {
  const fake = fakeRequest()
  const sources = sourcesFor(assembly(fake))
  assert.equal(typeof sources.reads.list, 'function')
  assert.equal('report' in sources, false)
  assert.equal('moderate' in sources, false)
})

test('B6 出口只开放 R7 的 12 个标准路径，富内容与会话外部路径被拒绝', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const community = built.session.community
  assert.ok(community)
  assert.equal(built.session.confirmGuest(community.current()), true)
  const guest = community.current()
  const request = (path: string, method: 'GET' | 'POST' | 'DELETE' = 'GET') => ({
    url: `${ROOT}${path}`,
    method,
    headers: {
      'Cache-Control': 'no-store',
      ...(method === 'POST' ? { 'Content-Type': 'application/json', 'Idempotency-Key': 'k', 'X-Mutation-Started-At-Ms': '1' } : {}),
    },
    ...(method === 'POST' ? { body: { body: 'x' } } : {}),
    cache: 'no-store' as const,
    redirect: 'error' as const,
    retries: 0 as const,
    credentials: 'omit' as const,
  })
  const list = community.requestOnce(guest, request('/posts?limit=20'))
  fake.calls.at(-1)!.reply(200, { items: [], nextCursor: null, asOfMs: 1 })
  assert.equal((await list.result).status, 200)
  // 成员路径与 R7 未覆盖路径都被出口拒绝。
  await assert.rejects(community.requestOnce(guest, request('/me/posts')).result)
  for (const path of ['/reports', '/media', '/moderation/reports', '/topics/t1/posts', '/posts/p1/images']) {
    await assert.rejects(community.requestOnce(guest, request(path)).result)
  }
})

test('R7 客户端在门控装配中与 B6 共享唯一成员令牌', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  await signIn(fake, built)
  const sources = sourcesFor(built)
  const pending = sources.reads.post({ postId: 'p1' })
  await settle()
  const call = fake.calls.at(-1)!
  assert.equal(call.header.Authorization, `Bearer ${TOKEN}`)
  call.reply(200, { postId: 'p1', title: '题', category: 'networkExperience', excerpt: '摘要', nickname: '合成甲', publishedAtMs: 1, replyCount: 0, body: '正文', revision: 1 })
  const post = await pending
  assert.equal(post.revision, 1)
  // 投影字段不伪造：R7 无图片/话题。
  assert.deepEqual(post.imageIds, [])
  assert.equal(post.imageCount, 0)
})

test('同一公开读在旧云路径下失败、Hub 新路径下通过', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const legacy = createCommunitySources(undefined)
  await assert.rejects(legacy.reads.list(), /微信云服务暂不可用/)

  const hub = sourcesFor(built)
  assert.equal(built.session.confirmGuest(built.session.community!.current()), true)
  const pending = hub.reads.list({ limit: 20 })
  await settle()
  fake.calls.at(-1)!.reply(200, { items: [], nextCursor: null, asOfMs: 1 })
  assert.deepEqual(await pending, { items: [], nextCursor: null, asOfMs: 1 })
})

test('会话失效后旧身份句柄失效，页面不会复用旧视图', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const identity = createHubCommunityIdentity(built.community)
  identity.subscribe(() => {})
  await signIn(fake, built)
  fake.calls.at(-1)!.reply(200, { nickname: '甲', canModerate: false })
  await settle()
  assert.ok(identity.currentCredential())
  built.session.invalidate()
  assert.equal(identity.currentCredential(), null)
  assert.equal(identity.currentSession().status, 'guest')
})
