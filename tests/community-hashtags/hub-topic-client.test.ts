import type { AnonymousTopicPort, HubTopicCursor, HubTopicOptions, HubTopicPage } from '../../src/features/community-hashtags/hub-topic-client.ts'
import type { PostSummary } from '../../src/features/community/hub-r7-contract.ts'
import type { CommunityResult } from '../../src/features/community/hub-r7-response.ts'
import type { CommunitySession, CommunitySessionPort } from '../../src/features/community/hub-r7-session.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { createHubTopicClient } from '../../src/features/community-hashtags/hub-topic-client.ts'
import { createHubR7Community } from '../../src/features/community/hub-r7-client.ts'
import { postSummary } from '../../src/features/community/hub-r7-contract.ts'
import { createHubSessionClient } from '../../src/platform/hub/index.ts'

const appBase = 'https://fixture.invalid/api/v1/apps/test-speeds'
const environment = 'fixture'
const root = `${appBase}/precision-speed/community`
const headers = { 'x-request-id': 'fixture', 'cache-control': 'no-store', 'content-type': 'application/json' }
const topic = { topicId: 'tag/a', name: '宽带', publicPostCount: 3 }
const core = { postId: 'post-1', category: 'networkExperience', title: '标题', excerpt: '概要', nickname: '用户', publishedAtMs: 49, replyCount: 0 }
const post = {
  ...core,
  topics: [{ topicId: 'tag-b', name: '路由' }, { topicId: topic.topicId, name: topic.name }],
  remainingTopicCount: 1,
}
const page = (items: unknown[] = [], nextCursor: string | null = null) => ({ topic, items, nextCursor, asOfMs: 50 })
const zero = { ...page(), topic: { ...topic, publicPostCount: 0 } }
const member = { kind: 'member', generation: 1, userId: 'aabbccdd-1234-4321-a123-000000000001' } as const

function request(input: HubHttpRequest) {
  let resolve!: (response: HubHttpResponse) => void
  let reject!: (error: Error) => void
  const result = new Promise<HubHttpResponse>((yes, no) => {
    resolve = yes
    reject = no
  })
  const call = {
    input,
    reply: (body: unknown, status = 200, extra = {}) => resolve({ status, headers: { ...headers, ...extra }, body }),
    reject: () => reject(new Error('fixture dependency outage')),
    cancelled: 0,
  }
  return {
    call,
    result,
    cancel: () => {
      call.cancelled++
    },
  }
}

function fixture(initial: CommunitySession = member, options: Partial<HubTopicOptions> = {}, withSession = true) {
  let scope = initial
  let clock = 20
  let currentCalls = 0
  const listeners = new Set<() => void>()
  const searches: ReturnType<typeof request>['call'][] = []
  const posts: (ReturnType<typeof request>['call'] & { scope: CommunitySession })[] = []
  function change(latest: CommunitySession, notify = true) {
    scope = latest
    if (notify) {
      listeners.forEach(listener => listener())
    }
  }
  const anonymous: AnonymousTopicPort = {
    appBase,
    environment,
    requestOnce(input) {
      const task = request(input)
      searches.push(task.call)
      return task
    },
  }
  const session: CommunitySessionPort = {
    appBase,
    environment,
    current() {
      currentCalls++
      return scope
    },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    requestOnce(expected, input) {
      assert.deepEqual(expected, scope)
      const task = request(input)
      posts.push(Object.assign(task.call, { scope: expected }))
      return task
    },
  }
  const client = createHubTopicClient({ origin: 'https://fixture.invalid', app: 'test-speeds', environment, anonymous, ...(withSession && { session }), postSummary, now: () => clock, ...options })
  return {
    client,
    searches,
    posts,
    change,
    advance(ms: number) {
      clock += ms
    },
    currentCalls: () => currentCalls,
    subscribers: () => listeners.size,
  }
}

function cursorFrom(result: CommunityResult<HubTopicPage>): HubTopicCursor {
  if (!result.ok || !result.value.nextCursor) {
    throw new Error('应返回续页句柄')
  }
  return result.value.nextCursor
}

function failure(code: string, status?: number, retryable = false) {
  return { ok: false, error: { code, retryable, ...(status === undefined ? {} : { status }) } }
}
const error = (code: string) => ({ code, message: 'fixture error', details: null })

function expectedRequest(path: string) {
  return { url: `${root}${path}`, method: 'GET', headers: { 'Cache-Control': 'no-store' }, credentials: 'omit', cache: 'no-store', redirect: 'error', retries: 0 }
}

test('纯匿名端口发送字面编码的 Unicode 查询，完全不读取已登录会话', async () => {
  const f = fixture()
  const query = '　#  Cafe\u0301  '
  const task = f.client.searchTopics({ query, limit: 2 })
  assert.deepEqual(f.searches[0].input, expectedRequest(`/topics?query=${encodeURIComponent(query)}&limit=2`))
  const match = { ...topic, name: 'Café' }
  const result = { items: [match, { ...topic, topicId: 'prefix', name: 'Café 慢' }], asOfMs: 61, exactTopicId: match.topicId }
  f.searches[0].reply(result)
  assert.deepEqual(await task.result, { ok: true, value: result })
  assert.equal(f.currentCalls(), 0)
  assert.equal(f.posts.length, 0)
})

test('搜索可省略精确项，支持发现、单字和连字符查询；拒绝非法输入和旧字段', async () => {
  const f = fixture()
  for (const [index, query] of [undefined, '', '　# ', '宽', '-'].entries()) {
    const task = f.client.searchTopics(query === undefined ? {} : { query })
    assert.deepEqual(f.searches[index].input, expectedRequest(`/topics?${query === undefined ? '' : `query=${encodeURIComponent(query)}&`}limit=20`))
    f.searches[index].reply({ items: [], asOfMs: 60 })
    assert.deepEqual(await task.result, { ok: true, value: { items: [], asOfMs: 60 } })
  }
  for (const input of [{ query: '😀' }, { query: 'a'.repeat(21) }, { query: '\uD800' }, { query: 'a&b' }, { cursor: 'old' }, { limit: 21 }]) {
    assert.deepEqual(await f.client.searchTopics(input as never).result, failure('BAD_REQUEST'))
  }
  assert.equal(f.searches.length, 5)
})

test('搜索预算、服务输入错误、限流及断连不产生空成功或后台重试', async () => {
  const f = fixture()
  const budget = f.client.searchTopics()
  f.searches[0].reply(error('service_unavailable'), 503)
  assert.deepEqual(await budget.result, failure('UNAVAILABLE', 503, true))
  const bad = f.client.searchTopics({ query: '宽' })
  f.searches[1].reply(error('invalid_input'), 422)
  assert.deepEqual(await bad.result, failure('BAD_REQUEST', 422))
  const rate = f.client.searchTopics()
  f.searches[2].reply(error('too_many_requests'), 429, { 'Retry-After': '7' })
  assert.deepEqual(await rate.result, { ok: false, error: { code: 'RATE_LIMITED', status: 429, retryable: true, retryAfterSeconds: 7 } })
  const dropped = f.client.searchTopics()
  f.searches[3].reject()
  assert.deepEqual(await dropped.result, failure('UNAVAILABLE', undefined, true))
  assert.equal(f.searches.length, 4)
  assert.equal(f.currentCalls(), 0)
})

test('搜索严格检查精确项、计数和响应边界', async () => {
  const f = fixture()
  // Hub 的 TopicSearch 响应必须带 `asOfMs`（本次读取快照的可信毫秒时点）；缺它或类型不对都算违约。
  const malformed = [
    { items: [] },
    { items: [], exactTopicId: null },
    { items: [], exactTopicId: 'missing' },
    { items: [{ ...topic, publicPostCount: 0 }], asOfMs: 60 },
    { items: [{ ...topic, name: 'Cafe\u0301' }], asOfMs: 60 },
    { items: [topic, { ...topic, topicId: 'other' }], asOfMs: 60 },
    { ok: true, data: { items: [], asOfMs: 60 } },
    { items: [], cursor: null, asOfMs: 60 },
    { items: [], asOfMs: '60' },
    { items: [], asOfMs: 60, total: 0 },
  ]
  for (const [index, body] of malformed.entries()) {
    const task = f.client.searchTopics({ limit: 1 })
    f.searches[index].reply(body)
    assert.deepEqual(await task.result, failure('PROTOCOL'))
  }
})

test('Hub 现行 TopicSearch 响应（含 asOfMs）通过搜索契约，空结果不再被误判为违约', async () => {
  const f = fixture()
  const empty = f.client.searchTopics({ limit: 1 })
  f.searches[0].reply({ items: [], asOfMs: 1750000000000 })
  assert.deepEqual(await empty.result, { ok: true, value: { items: [], asOfMs: 1750000000000 } })
  const hit = f.client.searchTopics({ query: '宽带', limit: 2 })
  const body = { items: [topic], asOfMs: 1750000000001, exactTopicId: topic.topicId }
  f.searches[1].reply(body)
  assert.deepEqual(await hit.result, { ok: true, value: body })
  assert.equal(f.searches.length, 2)
  assert.equal(f.currentCalls(), 0)
})

test('已知零帖与未知话题分开，只有真正游客才走游客代次', async () => {
  const guest = { kind: 'guest', generation: 0 } as const
  const f = fixture(guest)
  const task = f.client.topicPosts(topic.topicId)
  assert.deepEqual(f.posts[0].scope, guest)
  assert.deepEqual(f.posts[0].input, expectedRequest('/topics/tag%2Fa/posts?limit=20'))
  f.posts[0].reply(zero)
  assert.deepEqual(await task.result, { ok: true, value: zero })
  const unknown = f.client.topicPosts('missing')
  f.posts[1].reply(error('not_found'), 404)
  assert.deepEqual(await unknown.result, failure('NOT_FOUND', 404))
  f.change({ kind: 'unavailable', generation: 1 })
  assert.deepEqual(await f.client.topicPosts('missing').result, failure('UNAVAILABLE', undefined, true))
  assert.equal(f.posts.length, 2)
})

test('先验 B2 投影再把仅去除两字段的核心交给注入的 R7 guard', async () => {
  const seen: unknown[] = []
  const f = fixture(member, { postSummary: (value): value is PostSummary => {
    seen.push(value)
    return postSummary(value)
  } })
  const memberPost = { ...post, mine: true }
  const first = f.client.topicPosts(topic.topicId)
  const second = { ...post, postId: 'post-0', category: 'broadbandPlan', topics: [], remainingTopicCount: 0 }
  f.posts[0].reply(page([memberPost, second]))
  assert.deepEqual(await first.result, { ok: true, value: page([memberPost, second]) })
  assert.deepEqual(seen, [{ ...core, mine: true }, { ...core, postId: 'post-0', category: 'broadbandPlan' }])
  const bad = [core, { ...post, topics: [...post.topics, post.topics[0]] }, { ...post, remainingTopicCount: 4 }, { ...post, topics: [], remainingTopicCount: 1 }, { ...post, topics: [post.topics[0], post.topics[0]] }, { ...post, remainingTopicCount: 0.5 }, // 有图数却没有首图是配图投影的违约形状。
    { ...post, imageCount: 1 }, { ...post, title: '' }]
  for (const [index, item] of bad.entries()) {
    const task = f.client.topicPosts(topic.topicId)
    f.posts[index + 1].reply(page([item]))
    assert.deepEqual(await task.result, failure('PROTOCOL'))
  }
  // Hub 给概要加可选字段属于契约内演进：投影先验放行，页面只读登记字段。
  const evolving = f.client.topicPosts(topic.topicId)
  const withNewField = { ...post, attachment: { source: 'userShare', downloadBps: 1, uploadBps: 0, latencyMs: 0 }, pinnedAtMs: 51 }
  f.posts.at(-1)!.reply(page([withNewField]))
  assert.deepEqual(await evolving.result, { ok: true, value: page([withNewField]) })
  // 已登记字段的形状仍然严格：附件少一个键、多一个键都判违约。
  for (const attachment of [{ source: 'userShare', downloadBps: 1, uploadBps: 0 }, { source: 'userShare', downloadBps: 1, uploadBps: 0, latencyMs: 0, nodeLabel: '合成节点' }]) {
    const task = f.client.topicPosts(topic.topicId)
    f.posts.at(-1)!.reply(page([{ ...post, attachment }]))
    assert.deepEqual(await task.result, failure('PROTOCOL'))
  }
  assert.equal(seen.length, 7)
  f.change({ kind: 'guest', generation: 2 })
  const guest = f.client.topicPosts(topic.topicId)
  f.posts.at(-1)!.reply(page([memberPost]))
  assert.deepEqual(await guest.result, failure('PROTOCOL'))
})

test('opaque 游标绑定实例、原话题、页长和会话；中途空页仍按 Hub 游标续读', async () => {
  const f = fixture()
  const first = f.client.topicPosts(topic.topicId, { limit: 1 })
  f.posts[0].reply(page([post], 'opaque+=/'))
  const one = await first.result
  const cursor = cursorFrom(one)
  assert.deepEqual(Object.keys(cursor), [])
  assert.ok(Object.isFrozen(cursor))
  const other = fixture()
  assert.deepEqual(await other.client.topicPosts(topic.topicId, { limit: 1, cursor }).result, failure('CURSOR_INVALID'))
  assert.deepEqual(await f.client.topicPosts('other', { limit: 1, cursor }).result, failure('CURSOR_INVALID'))
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { limit: 2, cursor }).result, failure('CURSOR_INVALID'))
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { limit: 1, cursor: 'raw' as unknown as HubTopicCursor }).result, failure('CURSOR_INVALID'))
  const second = f.client.topicPosts(topic.topicId, { limit: 1, cursor })
  assert.deepEqual(f.posts[1].input, expectedRequest('/topics/tag%2Fa/posts?limit=1&cursor=opaque%2B%3D%2F'))
  f.posts[1].reply(page([], 'another'))
  const two = await second.result
  const continuation = cursorFrom(two)
  assert.deepEqual(two, { ok: true, value: { ...page(), nextCursor: continuation } })
  const third = f.client.topicPosts(topic.topicId, { limit: 1, cursor: continuation })
  f.posts[2].reply(page())
  assert.deepEqual(await third.result, { ok: true, value: page() })
  f.change({ ...member, generation: 2 })
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { limit: 1, cursor }).result, failure('CURSOR_INVALID'))
  assert.equal(f.posts.length, 3)
  assert.equal(other.posts.length, 0)
})

test('错话题/锚点不被接受，422 保留且不用失效游标重发，30 分钟从首屏计', async () => {
  const f = fixture()
  const wrong = f.client.topicPosts(topic.topicId)
  f.posts[0].reply({ ...page(), topic: { ...topic, topicId: 'other' } })
  assert.deepEqual(await wrong.result, failure('PROTOCOL'))
  const task = f.client.topicPosts(topic.topicId)
  f.posts[1].reply(page([], 'cursor'))
  const first = await task.result
  const cursor = cursorFrom(first)
  const wrongAnchor = f.client.topicPosts(topic.topicId, { cursor })
  f.posts[2].reply({ ...page(), asOfMs: 51 })
  assert.deepEqual(await wrongAnchor.result, failure('PROTOCOL'))
  f.advance(29 * 60 * 1000)
  const follow = f.client.topicPosts(topic.topicId, { cursor })
  f.posts[3].reply(page([], 'new'))
  const newer = await follow.result
  const newerCursor = cursorFrom(newer)
  const expired = f.client.topicPosts(topic.topicId, { cursor })
  f.posts[4].reply(error('cursor_invalid'), 422)
  assert.deepEqual(await expired.result, failure('CURSOR_INVALID', 422))
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { cursor }).result, failure('CURSOR_INVALID'))
  f.advance(60 * 1000)
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { cursor: newerCursor }).result, failure('CURSOR_INVALID'))
  assert.equal(f.posts.length, 5)
})

let loginCode = 0
const challenge = { 'WWW-Authenticate': 'Bearer' }
const bearer = 'A'.repeat(43)

function composition() {
  const calls: ReturnType<typeof request>['call'][] = []
  const target = { origin: 'https://fixture.invalid', app: 'test-speeds' }
  const holder = createHubSessionClient(target, {
    requestOnce(input) {
      const task = request(input)
      calls.push(task.call)
      return task
    },
    requestLoginCode: () => ({ result: Promise.resolve(`topic-login-${++loginCode}`), cancel: () => {} }),
  }, () => 50, {
    environment,
    pathPrefix: '/precision-speed/community',
    access: ({ method, path }) => method === 'GET' && (path === '/posts' || path === '/topics/tag%2Fa/posts') ? 'public' : undefined,
  }, undefined, { create: async () => '11111111-1111-4111-8111-111111111111' })
  const session = holder.community
  assert.ok(session)
  const { client, searches } = fixture(member, { ...target, session })
  const r7 = createHubR7Community({ ...target, environment, session })
  return {
    client,
    r7,
    searches,
    calls,
    async signIn(userId: string = member.userId, token = bearer) {
      const task = holder.loginFromIntent()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(calls.at(-1)?.input.url, `${appBase}/platform/auth/sessions`)
      calls.at(-1)!.reply({ token, token_type: 'Bearer', expires_at: '2031-01-01T00:00:00.012+00:00', user: { id: userId } }, 201)
      const result = await task.result
      assert.ok(result.ok)
      if (result.value.kind === 'confirm-identity') {
        assert.deepEqual(holder.confirmIdentity(result.value.confirmation), { ok: true, value: { userId } })
      }
      assert.equal(session.current().kind, 'member')
    },
  }
}

test('B6 当前 401 仅归原 B2 任务，同代 B2/R7 取消及清理，匿名搜索继续', async () => {
  const f = composition()
  await f.signIn()
  const first = f.client.topicPosts(topic.topicId)
  f.calls[1].reply(page([{ ...post, mine: true }], 'private-cursor'))
  let cached: CommunityResult<HubTopicPage> | undefined = await first.result
  const cursor = cursorFrom(cached)
  let notifications = 0
  f.client.onSessionChange(() => {
    cached = undefined
    notifications++
  })
  const origin = f.client.topicPosts(topic.topicId, { cursor })
  const peer = f.client.topicPosts(topic.topicId)
  const r7Peer = f.r7.list()
  const search = f.client.searchTopics()
  assert.deepEqual(f.calls[2].input, {
    ...expectedRequest('/topics/tag%2Fa/posts?limit=20&cursor=private-cursor'),
    headers: { 'Cache-Control': 'no-store', 'Authorization': `Bearer ${bearer}` },
  })
  assert.deepEqual(f.searches[0].input, expectedRequest('/topics?limit=20'))
  f.calls[2].reply(error('unauthorized'), 401, challenge)
  assert.deepEqual(await origin.result, failure('AUTH_REQUIRED', 401))
  assert.deepEqual(await peer.result, failure('SESSION_CHANGED'))
  assert.deepEqual(await r7Peer.result, failure('SESSION_CHANGED'))
  assert.deepEqual(f.calls.slice(2).map(call => call.cancelled), [0, 1, 1])
  assert.equal(cached, undefined)
  assert.equal(notifications, 1)
  assert.equal(f.client.current()?.kind, 'unavailable')
  assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
  assert.equal(f.calls.length, 5)
  f.searches[0].reply({ items: [topic], asOfMs: 60 })
  assert.deepEqual(await search.result, { ok: true, value: { items: [topic], asOfMs: 60 } })
  assert.equal(f.searches[0].cancelled, 0)
  assert.equal(f.searches.length, 1)
  await f.signIn()
  assert.deepEqual(await f.client.topicPosts(topic.topicId, { cursor }).result, failure('CURSOR_INVALID'))
  assert.equal(f.calls.length, 6)
})

test('B6 坏挑战闭锁旧代，但原 B2 任务没有授权归因', async () => {
  const f = composition()
  await f.signIn()
  const origin = f.client.topicPosts(topic.topicId)
  const peer = f.r7.list()
  f.calls[1].reply(error('unauthorized'), 401, { 'WWW-Authenticate': 'Basic' })
  assert.deepEqual(await origin.result, failure('PROTOCOL'))
  assert.deepEqual(await peer.result, failure('SESSION_CHANGED'))
  assert.equal(f.calls[2].cancelled, 1)
  assert.equal(f.client.current()?.kind, 'unavailable')
  assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
  assert.equal(f.calls.length, 3)
  assert.equal(f.searches.length, 0)
})

test('帖子端口的裸 401 是协议失败，匿名搜索的解码仍独立', async () => {
  const f = fixture()
  let notifications = 0
  f.client.onSessionChange(() => {
    notifications++
  })
  const origin = f.client.topicPosts(topic.topicId)
  const peer = f.client.topicPosts(topic.topicId)
  const search = f.client.searchTopics()
  f.posts[0].reply(error('unauthorized'), 401, challenge)
  f.searches[0].reply(error('unauthorized'), 401, challenge)
  assert.deepEqual(await origin.result, failure('PROTOCOL'))
  assert.deepEqual(await search.result, failure('AUTH_REQUIRED', 401))
  assert.equal(notifications, 0)
  assert.equal(f.client.isCurrent(member), true)
  assert.equal(f.posts[1].cancelled, 0)
  f.posts[1].reply(zero)
  assert.deepEqual(await peer.result, { ok: true, value: zero })
  assert.equal(f.posts.length, 2)
  assert.equal(f.searches.length, 1)
})

test('同步换代后返回的原生任务也取消；取消失败只闭锁对应读取端口', async () => {
  let listener!: () => void
  let cancelled = 0
  let scope: CommunitySession = member
  const f = fixture(member, { session: {
    appBase,
    environment,
    current: () => scope,
    onChange(notify) {
      listener = notify
      return () => {}
    },
    requestOnce() {
      scope = { kind: 'guest', generation: 2 }
      listener()
      return {
        result: Promise.resolve({ status: 200, headers, body: zero }),
        cancel() {
          cancelled++
          throw new Error('无法取消')
        },
      }
    },
  } })
  assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('SESSION_CHANGED'))
  assert.equal(cancelled, 1)
  assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
  const search = f.client.searchTopics()
  f.searches[0].reply({ items: [], asOfMs: 60 })
  assert.deepEqual(await search.result, { ok: true, value: { items: [], asOfMs: 60 } })
})

test('B6 换号后晚到的旧 B2 401 不影响新账号、R7 在途请求或新游标', async () => {
  const f = composition()
  await f.signIn()
  const scope = f.client.current()!
  const old = f.client.topicPosts(topic.topicId)
  const nextUser = 'aabbccdd-1234-4321-a123-000000000002'
  await f.signIn(nextUser, 'B'.repeat(43))
  assert.equal(f.client.isCurrent(scope), false)
  assert.deepEqual(await old.result, failure('SESSION_CHANGED'))
  assert.equal(f.calls[1].cancelled, 1)
  const newScope = f.client.current()!
  assert.ok(newScope.kind === 'member' && newScope.userId === nextUser)
  const first = f.client.topicPosts(topic.topicId)
  f.calls[3].reply(page([post], 'new-cursor'))
  const cursor = cursorFrom(await first.result)
  const r7Peer = f.r7.list()
  let notifications = 0
  f.client.onSessionChange(() => {
    notifications++
  })
  f.calls[1].reply(error('unauthorized'), 401, challenge)
  f.calls[4].reply({ items: [core], nextCursor: null, asOfMs: 50 })
  assert.deepEqual(await r7Peer.result, { ok: true, value: { items: [core], nextCursor: null, asOfMs: 50 } })
  assert.equal(notifications, 0)
  assert.equal(f.client.isCurrent(newScope), true)
  const next = f.client.topicPosts(topic.topicId, { cursor })
  assert.equal(f.calls[5].input.url, `${root}/topics/tag%2Fa/posts?limit=20&cursor=new-cursor`)
  f.calls[5].reply(page())
  assert.deepEqual(await next.result, { ok: true, value: page() })
  assert.equal(f.calls.length, 6)
  assert.equal(f.searches.length, 0)
})

test('已主动取消的 B2 任务迟到 401，不终止仍在用的同代会话', async () => {
  const f = composition()
  await f.signIn()
  const scope = f.client.current()!
  const cancelled = f.client.topicPosts(topic.topicId)
  const peer = f.client.topicPosts(topic.topicId)
  cancelled.cancel()
  f.calls[1].reply(error('unauthorized'), 401, challenge)
  f.calls[2].reply(zero)
  assert.deepEqual(await cancelled.result, failure('CANCELLED'))
  assert.deepEqual(await peer.result, { ok: true, value: zero })
  assert.equal(f.client.isCurrent(scope), true)
  assert.deepEqual(f.calls.slice(1).map(call => call.cancelled), [1, 0])
})

test('请求失效、主动取消及销毁都屏蔽晚到成功；没有回退出口', async () => {
  const f = fixture()
  const posts = f.client.topicPosts(topic.topicId)
  const search = f.client.searchTopics()
  search.cancel()
  search.cancel()
  assert.deepEqual(await search.result, failure('CANCELLED'))
  assert.equal(f.searches[0].cancelled, 1)
  f.searches[0].reply({ items: [topic], asOfMs: 60 })
  f.change({ kind: 'guest', generation: 2 }, false)
  f.posts[0].reply(page([post]))
  assert.deepEqual(await posts.result, failure('SESSION_CHANGED'))
  const inFlight = f.client.topicPosts(topic.topicId)
  const newSearch = f.client.searchTopics()
  f.client.dispose()
  assert.equal(f.subscribers(), 0)
  assert.deepEqual(await newSearch.result, failure('CANCELLED'))
  assert.deepEqual(await inFlight.result, failure('SESSION_CHANGED'))
  assert.equal(f.posts[1].cancelled, 1)
  assert.equal(f.searches[1].cancelled, 1)
  assert.deepEqual(await f.client.searchTopics().result, failure('UNAVAILABLE', undefined, true))
  assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
  assert.equal(f.posts.length, 2)
  assert.equal(f.searches.length, 2)
})

test('错权威/应用/环境及无会话端口闭锁受影响入口', async () => {
  for (const options of [{ app: 'wrong-app' }, { origin: 'https://wrong.invalid' }, { environment: 'wrong' }, { origin: 'http://fixture.invalid' }]) {
    const f = fixture(member, options)
    assert.deepEqual(await f.client.searchTopics().result, failure('UNAVAILABLE', undefined, true))
    assert.deepEqual(await f.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
    assert.equal(f.currentCalls(), 0)
    assert.equal(f.subscribers(), 0)
    assert.equal(f.searches.length + f.posts.length, 0)
  }
  const anonymousOnly = fixture(member, {}, false)
  assert.deepEqual(await anonymousOnly.client.topicPosts(topic.topicId).result, failure('UNAVAILABLE', undefined, true))
  const task = anonymousOnly.client.searchTopics()
  anonymousOnly.searches[0].reply({ items: [], asOfMs: 60 })
  assert.deepEqual(await task.result, { ok: true, value: { items: [], asOfMs: 60 } })
})
