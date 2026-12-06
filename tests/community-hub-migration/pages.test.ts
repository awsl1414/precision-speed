import type { WechatRequest } from '../../src/platform/wechat/request.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
    confirmGuestRead: built.community.confirmGuestRead,
    media: built.community.media,
  })
}

// 身份来自 Hub 投影时才有 `context()`；闭锁身份没有它，据此区分是否已装配 Hub。
function hubContext(identity: unknown): unknown {
  return typeof identity === 'object' && identity !== null && 'context' in identity
    ? (identity as { context: () => unknown }).context()
    : undefined
}

test('门控关闭时来源层闭锁：零请求、不装配 Hub，也不回落到第二条后端', async () => {
  const closed = createCommunitySources(undefined)
  assert.equal(closed.identity.currentAccount?.(), undefined)
  assert.equal(hubContext(closed.identity), undefined)
  assert.equal(closed.identity.getSnapshot().session.status, 'guest')
  await assert.rejects(closed.reads.list(), error => error instanceof Error && error.message === 'UNAVAILABLE')
  await assert.rejects(closed.author.mine({ limit: 20 }, 'hub:0:anonymous'), error => error instanceof Error && error.message === 'UNAVAILABLE')
  const confirmation = closed.confirmations(() => {})
  const outcome = await confirmation.confirm({ op: 'community.createReply' as const, input: { postId: 'p1', body: '回复' } })
  assert.equal(outcome.status, 'failed')
  confirmation.dispose()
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

test('无会话时成员读取返回不可用，且不发起任何请求', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = sourcesFor(built)
  // Hub 装配后身份带稳定主体标识；闭锁身份没有 `currentAccount`。
  assert.equal(typeof sources.identity.currentAccount, 'function')
  const pending = sources.author.mine({ limit: 20 }, 'hub:0:anonymous')
  const rejection = assert.rejects(pending, error => error instanceof Error && error.message === 'UNAVAILABLE')
  await settle()
  assert.equal(fake.calls.length, 0, '无会话时不得发请求')
  await rejection
})

test('迁移后的写入经 R7 发送页面字段：话题透传，图片与附件原样发出并存缺口', async () => {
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
  // 身份投影的 `me/context` 读取与本行写入并发，不能再拿「最后一条请求」当写入回包。
  const call = fake.calls.find(entry => entry.method === 'POST' && entry.url === `${ROOT}/posts/p1/replies`)!
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${ROOT}/posts/p1/replies`)
  assert.equal(call.header['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(decoder.decode(call.data!)), { body: '回复' })
  assert.ok(call.header['Idempotency-Key'])
  call.reply(201, { reply: { replyId: 'r1', nickname: '合成甲', body: '回复', publishedAtMs: 1, mine: true }, replyCount: 1 })
  assert.equal((await first).status, 'saved')

  // 话题在 Hub 已实现：前端不判断“是否启用”，直接按顺序透传。
  const post = confirmation.confirm({
    op: 'community.submitPost',
    input: {
      draftId: 'd1',
      category: 'networkExperience',
      title: '题',
      body: '正文',
      imageIds: [],
      topics: [{ topicId: 'tag-a' }, { name: '新话题' }],
    },
  })
  await settle()
  const topicCall = fake.calls.at(-1)!
  assert.equal(topicCall.url, `${ROOT}/posts`)
  assert.deepEqual(JSON.parse(decoder.decode(topicCall.data!)), {
    draftId: 'd1',
    category: 'networkExperience',
    title: '题',
    body: '正文',
    topics: [{ topicId: 'tag-a' }, { name: '新话题' }],
  })
  topicCall.reply(201, { postId: 'p2', revision: 1, submittedAtMs: 2, state: 'published', publishedAtMs: 2 })
  assert.equal((await post).status, 'saved')

  // Hub 的 CreatePost 还没有图片与测速记录字段：请求体照页面 DTO 发出，被拒后如实失败。
  const rich = confirmation.confirm({
    op: 'community.submitPost',
    input: {
      draftId: 'd3',
      category: 'networkExperience',
      title: '题',
      body: '正文',
      imageIds: ['img-1'],
      scoreReport: { resultId: '0f0f0f0f-0000-4000-8000-000000000001', expectedRevision: 'rev-1' },
    },
  })
  await settle()
  const richCall = fake.calls.at(-1)!
  const richBody = JSON.parse(decoder.decode(richCall.data!))
  assert.deepEqual(richBody.imageIds, ['img-1'])
  assert.equal(richBody.scoreReport.resultId, '0f0f0f0f-0000-4000-8000-000000000001')
  richCall.reply(422, { code: 'invalid_input', message: 'unknown field', details: null })
  const richOutcome = await rich
  assert.equal(richOutcome.status, 'failed')
  assert.ok(richOutcome.status === 'failed' && richOutcome.message.length > 0)
  confirmation.dispose()
})

test('公开读取把 Hub 话题投影成页面字段，缺字段降级空集合', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const sources = sourcesFor(built)
  assert.equal(built.session.confirmGuest(built.session.community!.current()), true)
  const pending = sources.reads.list({ limit: 20 })
  await settle()
  const base = { postId: 'p1', category: 'networkExperience', title: '题', excerpt: '摘要', nickname: '合成甲', publishedAtMs: 1, replyCount: 0 }
  fake.calls.at(-1)!.reply(200, {
    items: [
      { ...base, topics: [{ topicId: 'tag-a', name: '宽带' }, { topicId: 'tag-b', name: '路由' }], remainingTopicCount: 2 },
      base,
    ],
    nextCursor: null,
    asOfMs: 3,
  })
  const page = await pending
  assert.deepEqual(page.items[0].topics, [{ topicId: 'tag-a', name: '宽带' }, { topicId: 'tag-b', name: '路由' }])
  assert.equal(page.items[0].moreTopics, 2)
  assert.deepEqual(page.items[1].topics, [])
  assert.equal(page.items[1].moreTopics, false)

  const detail = sources.reads.post({ postId: 'p1' })
  await settle()
  fake.calls.at(-1)!.reply(200, {
    ...base,
    body: '正文',
    revision: 1,
    topics: [{ topicId: 'tag-a', name: '宽带' }, { topicId: 'tag-b', name: '路由' }, { topicId: 'tag-c', name: '光猫' }],
    remainingTopicCount: 0,
  })
  const post = await detail
  assert.equal(post.topics.length, 3)
  assert.equal(post.moreTopics, false)
})

test('社区列表页在打开时先提升游客再读公开列表，不在应用启动时提升', () => {
  const page = readFileSync('src/pages/community/index.vue', 'utf8')
  const load = page.slice(page.indexOf('onLoad('), page.indexOf('onShow('))
  assert.match(load, /communitySources\.confirmGuestRead\(\)/)
  // 提升必须早于首次列表读取，否则冷启动快照仍是 unavailable，公开读被拒。
  assert.ok(load.indexOf('confirmGuestRead') < load.indexOf('pager.reset'))
  // 应用启动只绑定历史与话题，不能在那里提升：会改变其它匿名路径的会话快照。
  const runtime = readFileSync('src/platform/wechat/hub-runtime.ts', 'utf8')
  const startup = runtime.slice(runtime.indexOf('export function ensureHubTrustedRuntime'))
  assert.doesNotMatch(startup, /confirmGuestRead/)
})

test('页面入口不按数据来源隐藏话题、图片、测速记录与举报', () => {
  const compose = readFileSync('src/community/pages/compose.vue', 'utf8')
  const detail = readFileSync('src/community/pages/detail.vue', 'utf8')
  // 这些是产品的直接功能：展示与否只看页面状态，不看后端来源。
  assert.doesNotMatch(compose, /communitySources\.hub/)
  assert.doesNotMatch(detail, /v-if="[^"]*communitySources\.hub/)
  assert.match(compose, /<view class="compose-topics">/)
  assert.match(compose, /<view v-if="imageSnapshot" id="compose-image-section">/)
  assert.match(compose, /<view id="compose-score-section" class="compose-score">/)
  assert.match(detail, /<ReportPrompt :target="reportTarget"/)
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
      ...(method === 'POST' ? { 'Content-Type': 'application/json', 'Idempotency-Key': 'k' } : {}),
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
  // 话题聚合读取已由宿主放行，仍是只读公开路径。
  const topics = community.requestOnce(guest, request('/topics/t1/posts?limit=20'))
  fake.calls.at(-1)!.reply(200, { items: [], nextCursor: null, asOfMs: 1, topic: { topicId: 't1', name: '宽带', publicPostCount: 0 } })
  assert.equal((await topics.result).status, 200)
  for (const path of ['/reports', '/media', '/moderation/reports', '/posts/p1/images']) {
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

test('同一公开读在闭锁来源下失败、Hub 装配后通过', async () => {
  const fake = fakeRequest()
  const built = assembly(fake)
  const closed = createCommunitySources(undefined)
  await assert.rejects(closed.reads.list(), /UNAVAILABLE/)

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
