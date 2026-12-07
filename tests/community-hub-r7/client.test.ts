import type { CommunitySession, CommunitySessionPort } from '../../src/features/community/hub-r7-session.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareAuthorRemoval, prepareAuthorRetry, prepareAuthorRevision } from '../../src/features/community-author/hub-r7-author.ts'
import { createHubR7Community } from '../../src/features/community/hub-r7-client.ts'
import { isUnauthorized } from '../../src/platform/hub/protocol.ts'

const origin = 'https://hub.example.test'
const base = `${origin}/api/v1/apps/precision-speed`
const root = `${base}/precision-speed/community`
const time = 1800000000000
const alice = '11111111-1111-4111-8111-111111111111'
const bob = '22222222-2222-4222-8222-222222222222'
const caption = { draftId: 'd /?', category: 'networkExperience', title: '测试标题', body: '正文' } as const
const summary = { postId: 'p1', title: caption.title, category: caption.category, excerpt: caption.body, publishedAtMs: time, replyCount: 0, nickname: '合成甲' }
const author = { postId: 'p1', title: caption.title, submittedAtMs: time, revision: 1, state: 'takenDown' } as const
const published = { postId: 'p1', revision: 1, submittedAtMs: time, state: 'published', publishedAtMs: time } as const
const reply = { replyId: 'r1', nickname: '合成甲', body: '回复', publishedAtMs: time, mine: true } as const
const window = 7 * 86400000
const headers = { 'Content-Type': 'application/json', 'X-Request-Id': 'synthetic', 'Cache-Control': 'no-store' }
const page = (items: unknown[], nextCursor: string | null = null, asOfMs = time) => ({ items, nextCursor, asOfMs })
const action = (key: string) => ({ key, startedAtMs: time })
const response = (status: number, body: unknown, extra = {}): HubHttpResponse => ({ status, headers: { ...headers, ...extra }, body })
const fault = (status: number, code: string, details: unknown = null, extra = {}) => response(status, { code, message: 'provider text must not escape', details }, extra)

function fixture(initial: CommunitySession = { kind: 'member', generation: 1, userId: alice }) {
  let session = initial
  let now = time
  let generation = initial.generation
  const listeners = new Set<() => void>()
  // 端口收到的是宿主形状（HubHttpRequest）；保留原始形状才能断言未裁剪的请求体。
  const requests: Array<HubHttpRequest & { capturedSession: CommunitySession }> = []
  const queue: Array<HubHttpResponse | Error | Promise<HubHttpResponse>> = []
  let cancels = 0
  let invalidations = 0
  function change(kind: 'guest' | 'unavailable' | 'member', userId = alice, settleOrigin?: () => void) {
    const version = ++generation
    session = kind === 'member' ? { kind, userId, generation: version } : { kind, generation: version }
    settleOrigin?.()
    listeners.forEach(listener => listener())
  }
  const port: CommunitySessionPort = {
    appBase: base,
    environment: 'test',
    current: () => session,
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    requestOnce: (reported, input, onTermination) => {
      assert.deepEqual(reported, session)
      const request = reported.kind === 'member'
        ? { ...input, headers: { ...input.headers, Authorization: 'Bearer synthetic-session' } }
        : input
      requests.push({ ...request, capturedSession: reported })
      assert.ok(request.url.startsWith(`${root}/`))
      assert.deepEqual([request.cache, request.retries, request.redirect, request.credentials], ['no-store', 0, 'error', 'omit'])
      const next = queue.shift()
      assert.ok(next, `unexpected ${request.method} ${request.url}`)
      const captured = session
      let cancelled = false
      return {
        result: (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)).then((reply) => {
          if (!cancelled && captured === session && reply.status === 401) {
            ++invalidations
            change('unavailable', alice, () => onTermination?.(isUnauthorized(reply) ? 'unauthorized' : 'invalid-401'))
            throw new Error('session terminated')
          }
          return reply
        }),
        cancel: () => {
          cancelled = true
          ++cancels
        },
      }
    },
  }
  const options = { origin, app: 'precision-speed', environment: 'test', session: port, now: () => now }
  return {
    client: createHubR7Community(options),
    options,
    requests,
    queue,
    change,
    setNow: (value: number) => {
      now = value
    },
    cancels: () => cancels,
    invalidations: () => invalidations,
  }
}

function success<T>(result: { ok: true, value: T } | { ok: false, error: { code: string } }): T {
  assert.equal(result.ok, true, result.ok ? undefined : result.error.code)
  return result.value
}
function failed(result: { ok: boolean, error?: { code: string } }, code: string) {
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, code)
}
function deferred() {
  let respond!: (value: HubHttpResponse) => void
  const promise = new Promise<HubHttpResponse>((resolve) => {
    respond = resolve
  })
  return { promise, respond }
}

test('七个读取入口，游客与本人投影分离，路径按段编码', async () => {
  const f = fixture({ kind: 'guest', generation: 0 })
  const { client, queue, requests } = f
  queue.push(response(200, page([summary])), response(200, { ...summary, body: caption.body, revision: 1 }), response(200, page([])))
  assert.deepEqual(success(await client.list({ category: 'networkExperience', limit: 1 }).result).items, [summary])
  assert.equal(success(await client.post('p1').result).revision, 1)
  assert.deepEqual(success(await client.replies('p /?#').result).items, [])
  failed(await client.mine().result, 'AUTH_REQUIRED')
  failed(client.prepareFirstPost(caption, action('unused')), 'AUTH_REQUIRED')
  assert.ok(requests.every(r => !('Authorization' in r.headers) && !('Idempotency-Key' in r.headers)))
  f.change('member')
  assert.equal(requests.length, 3)
  queue.push(response(200, page([author])), response(200, author), response(200, { post: null }), response(200, { nickname: null, canModerate: true }))
  assert.deepEqual(success(await client.mine().result).items, [author])
  assert.deepEqual(success(await client.myPost('p1').result), author)
  assert.equal(success(await client.draftStatus(caption.draftId).result).post, null)
  assert.deepEqual(success(await client.context().result), { nickname: null, canModerate: true }, '维护权限为真时如实读出，不能当成协议违约')
  assert.deepEqual(requests.map(r => `${r.method} ${r.url.slice(root.length)}`), [
    'GET /posts?category=networkExperience&limit=1',
    'GET /posts/p1',
    'GET /posts/p%20%2F%3F%23/replies?limit=20',
    'GET /me/posts?limit=20',
    'GET /me/posts/p1',
    'GET /me/drafts/d%20%2F%3F/submission',
    'GET /me/context',
  ])
  assert.ok(requests.slice(3).every(r => r.headers.Authorization === 'Bearer synthetic-session' && !r.body))
})

test('空页仍翻页；游标绑定实例、读者、筛选、页长和根时间', async () => {
  const f = fixture()
  const { client, queue, requests } = f
  queue.push(response(200, page([], 'one/+?')), response(200, page([summary])), fault(422, 'cursor_invalid'))
  const first = success(await client.list({ limit: 1 }).result)
  assert.equal(first.items.length, 0)
  assert.ok(first.nextCursor)
  const cursor = first.nextCursor
  failed(await client.mine({ limit: 1, cursor }).result, 'CURSOR_INVALID')
  failed(await client.list({ limit: 1, cursor, category: 'broadbandPlan' }).result, 'CURSOR_INVALID')
  failed(await client.list({ limit: 2, cursor }).result, 'CURSOR_INVALID')
  failed(await createHubR7Community(f.options).list({ limit: 1, cursor }).result, 'CURSOR_INVALID')
  assert.equal(success(await client.list({ limit: 1, cursor }).result).nextCursor, null)
  assert.equal(requests[1].url, `${root}/posts?limit=1&cursor=one%2F%2B%3F`)
  failed(await client.list({ limit: 1, cursor }).result, 'CURSOR_INVALID')
  f.setNow(time + 1800000)
  failed(await client.list({ limit: 1, cursor }).result, 'CURSOR_INVALID')
  f.setNow(time)
  f.change('member', bob)
  failed(await client.list({ limit: 1, cursor }).result, 'CURSOR_INVALID')
  for (const limit of [0, 51, 1.2, Number.NaN, '20', null]) {
    failed(await client.list({ limit: limit as number }).result, 'BAD_REQUEST')
  }
  assert.equal(requests.length, 3)
})

test('生产接口实测形状：带附件的条目能列出，服务端新增可选字段不再让整页失败', async () => {
  const { client, queue } = fixture()
  // 三个分类都回 200：网络体验首条带附件快照，宽带套餐条目不带。
  const attachment = { source: 'userShare', downloadBps: 295426068, uploadBps: 43968050, latencyMs: 10 }
  const broadband = { ...summary, postId: 'p2', category: 'broadbandPlan' }
  queue.push(response(200, page([{ ...summary, attachment }, broadband])))
  assert.deepEqual(success(await client.list().result).items, [{ ...summary, attachment }, broadband])
  // Hub 给概要加一个可选字段：客户端不认识它，但不能因此把整个列表判成协议异常。
  queue.push(response(200, page([{ ...summary, attachment, pinnedAtMs: time }])))
  assert.equal(success(await client.list().result).items.length, 1)
  // 已登记字段违约仍然拒绝：附件快照多一个键就是泄露。
  queue.push(response(200, page([{ ...summary, attachment: { ...attachment, nodeLabel: '合成节点' } }])))
  failed(await client.list().result, 'PROTOCOL')
})

test('拒绝旧信封、伪造字段、文字待审、坏时间、下架内容外泄及游客 mine', async () => {
  const f = fixture()
  const { client, queue } = f
  for (const body of [{ ok: true, data: page([]) }, true, page([{ ...summary, mine: false }]), { ...page([]), asOfMs: 1.5 }, { ...page([]), nextCursor: 0 }]) {
    queue.push(response(200, body))
    failed(await client.list().result, 'PROTOCOL')
  }
  for (const body of [{ ...author, body: '下架不应返回' }, { ...author, state: 'pending' }, { ...author, postId: 'other' }]) {
    queue.push(response(200, body))
    failed(await client.myPost('p1').result, 'PROTOCOL')
  }
  queue.push(response(200, { nickname: null, canModerate: 'true' }), response(200, { post: { ...published, publishedAtMs: time - 1 } }))
  failed(await client.context().result, 'PROTOCOL')
  failed(await client.draftStatus(caption.draftId).result, 'PROTOCOL')
  f.change('guest')
  queue.push(response(200, page([{ ...summary, mine: true }])))
  failed(await client.list().result, 'PROTOCOL')
})

test('五项写操作只发送锁定形状；两种作者重提分别发保存版模式和编辑项', async () => {
  const { client, queue, requests } = fixture()
  const first = success(client.prepareFirstPost(caption, action('first')))
  assert.equal(requests.length, 0)
  queue.push(response(201, published))
  assert.deepEqual(await client.confirm(first).result, { attribution: 'confirmed', receipt: published, httpStatus: 201 })
  queue.push(response(200, { ...author, state: 'reviewUnavailable', category: caption.category, body: caption.body, imageIds: [] }))
  const saved = success(await client.myPost('p1').result)
  const retry = success(prepareAuthorRetry(client, saved, action('retry')))
  queue.push(response(201, { ...published, revision: 2 }))
  assert.equal((await client.confirm(retry).result).attribution, 'confirmed')
  queue.push(response(200, { ...author, revision: 2, state: 'rejected', category: caption.category, body: caption.body, imageIds: [], issues: [{ field: 'body', reason: 'rejected' }], revisionDraft: { draftId: caption.draftId } }))
  const rejected = success(await client.myPost('p1').result)
  const revise = success(prepareAuthorRevision(client, rejected, { body: '修订正文' }, action('revise')))
  queue.push(response(201, { ...published, revision: 3 }), response(201, { reply, replyCount: 1 }))
  assert.equal((await client.confirm(revise).result).attribution, 'confirmed')
  assert.equal((await client.confirm(success(client.prepareReply('p1', { body: '回复' }, action('reply')))).result).attribution, 'confirmed')
  queue.push(response(200, { ...author, revision: 3 }), response(200, { removed: true }), response(200, { removed: true }))
  const removedDetail = success(await client.myPost('p1').result)
  assert.equal((await client.confirm(success(prepareAuthorRemoval(client, removedDetail, action('remove-post')))).result).attribution, 'confirmed')
  assert.equal((await client.confirm(success(client.prepareDeleteReply('r1', action('remove-reply'), 'p1'))).result).attribution, 'confirmed')
  const writes = requests.filter(r => r.method !== 'GET')
  assert.deepEqual(writes.map(r => [r.method, r.url.slice(root.length), r.headers['Idempotency-Key'], r.body]), [
    ['POST', '/posts', 'first', caption],
    ['POST', '/posts/p1/revisions', 'retry', { mode: 'retryUnchanged', expectedRevision: 1 }],
    ['POST', '/posts/p1/revisions', 'revise', { mode: 'revise', expectedRevision: 2, body: '修订正文' }],
    ['POST', '/posts/p1/replies', 'reply', { body: '回复' }],
    ['DELETE', '/posts/p1', 'remove-post', undefined],
    ['DELETE', '/replies/r1', 'remove-reply', undefined],
  ])
  // 删除同样必须带动作键：契约里 `posts/{postId}` 与 `replies/{replyId}` 的 DELETE 都把
  // `Idempotency-Key` 列为 required，缺它就只会换来 Hub 的 422 invalid_input。
  // 帖子删除另需版本前置条件，走 `X-Expected-Revision`；两者独立。
  const removePost = writes.find(w => w.url.endsWith('/posts/p1'))!
  assert.equal(removePost.headers['X-Expected-Revision'], '3')
  for (const write of writes) {
    // 契约已删除客户端动作时间头。
    assert.equal(write.headers['X-Mutation-Started-At-Ms'], undefined)
    assert.equal(write.headers['Content-Type'], write.method === 'POST' ? 'application/json' : undefined)
    assert.equal(Object.hasOwn(write, 'body'), write.method === 'POST')
  }
})

test('非法写形状、旧字段、坏话题项、伪造作者视图均零流量', () => {
  const { client, requests } = fixture()
  for (const extra of [{ scoreReport: null }, { attachment: null }, { source: 'cloud' }, { topics: [{ topicId: 'a', name: 'b' }] }, { topics: [{ name: '' }] }, { imageIds: [''] }]) {
    failed(client.prepareFirstPost({ ...caption, ...extra }, action('new')), 'BAD_REQUEST')
  }
  failed(client.prepareFirstPost({ ...caption, topics: Array.from({ length: 6 }, (_, index) => ({ name: `话题${index}a` })) }, action('many')), 'BAD_REQUEST')
  failed(client.prepareFirstPost({ ...caption, topics: [{ name: '甲a' }, { name: '甲a' }] }, action('dupe')), 'BAD_REQUEST')
  for (const input of [{ retryUnchanged: true, expectedRevision: 1 }, { mode: 'retryUnchanged', expectedRevision: 1, body: '混用' }, { mode: 'revise', expectedRevision: 1 }, { mode: 'revise', expectedRevision: 1, body: '修订', draftId: 'd1' }]) {
    failed(client.prepareRevision('p1', input as never, action('new')), 'BAD_REQUEST')
  }
  for (const key of ['', ' ', 'x\n', '中', 'x'.repeat(129)]) {
    failed(client.prepareFirstPost(caption, action(key)), 'BAD_REQUEST')
  }
  failed(client.prepareDeletePost('..', { expectedRevision: 1 }, action('delete')), 'BAD_REQUEST')
  failed(prepareAuthorRemoval(client, author, action('forged')), 'SESSION_CHANGED')
  assert.equal(requests.length, 0)
})

test('话题按页面顺序透传；图片与测速记录原样发出，Hub 未交付时按 not_implemented 拒绝', async () => {
  const { client, queue, requests } = fixture()
  const topics = [{ topicId: 'tag-a' }, { name: '新话题' }]
  const first = success(client.prepareFirstPost({ ...caption, topics }, action('topics')))
  queue.push(response(201, published))
  assert.equal((await client.confirm(first).result).attribution, 'confirmed')
  assert.deepEqual(requests.at(-1)!.body, { ...caption, topics })

  const attachments = [
    { field: 'imageIds', reason: 'unsupported' },
    { field: 'scoreReport', reason: 'unsupported' },
  ] as const
  const rich = success(client.prepareFirstPost({
    ...caption,
    draftId: 'd-rich',
    imageIds: ['i1', 'i2'],
    // 契约第 6 节：附件引用一条本人私存成绩，只带私存 ID 与不透明版本。
    scoreReport: { resultId: '0f0f0f0f-0000-4000-8000-000000000001', expectedRevision: 'rev-1' },
  }, action('rich')))
  // T36 定案：带 imageIds 或 scoreReport 的提交一律回 422 not_implemented，issues 先 imageIds 后 scoreReport。
  queue.push(fault(422, 'not_implemented', { issues: attachments }))
  const rejected = await client.confirm(rich).result
  // 请求确实发出，服务端拒绝后如实失败；这不是输入错误（BAD_REQUEST），也不是可重试的依赖故障（UNAVAILABLE）。
  assert.equal(rejected.attribution, 'rejected', JSON.stringify(rejected))
  assert.equal(rejected.attribution === 'rejected' ? rejected.error.code : '', 'NOT_IMPLEMENTED')
  assert.equal(rejected.attribution === 'rejected' ? rejected.error.retryable : undefined, false)
  assert.deepEqual(rejected.attribution === 'rejected' ? rejected.error.issues : undefined, attachments)
  assert.deepEqual(requests.at(-1)!.body?.imageIds, ['i1', 'i2'])
  assert.deepEqual(requests.at(-1)!.body?.scoreReport, { resultId: '0f0f0f0f-0000-4000-8000-000000000001', expectedRevision: 'rev-1' })
})

test('超时后仍是原确认：空草稿无归因、不能换新键或主体，原样 200 收敛', async () => {
  const f = fixture()
  const { client, queue, requests } = f
  const input = { ...caption, body: String(caption.body) }
  const meta = action('one')
  const first = success(client.prepareFirstPost(input, meta))
  input.body = 'changed'
  meta.key = 'changed'
  meta.startedAtMs += 1
  queue.push(new Error('lost reply'))
  assert.equal((await client.confirm(first).result).attribution, 'unknown')
  failed(client.prepareFirstPost(caption, action('other')), 'CONFLICT')
  f.change('member', bob)
  assert.equal((await client.confirm(first).result).attribution, 'not-sent')
  failed(await client.inspectOriginal(first).result, 'SESSION_CHANGED')
  f.change('member', alice)
  queue.push(response(200, published))
  assert.deepEqual(await client.confirm(first).result, { attribution: 'confirmed', httpStatus: 200, receipt: published })
  assert.equal((await client.confirm(first).result).attribution, 'confirmed')
  const writes = requests.filter(r => r.method !== 'GET')
  assert.equal(writes.length, 2)
  const [firstWire, replayWire] = writes.map(({ capturedSession: _, ...wire }) => wire)
  assert.deepEqual(replayWire, firstWire)
  assert.deepEqual(writes[0].body, caption)
})

test('两个 409 归因为不同停态；私有后续版本只更新现状，普通 404 不结清未知', async () => {
  for (const [kind, expected] of [['submission_superseded', 'superseded'], ['action_unattributed', 'unattributed'], [null, 'unknown']] as const) {
    const { client, queue, requests } = fixture()
    const first = success(client.prepareFirstPost(caption, action('one')))
    queue.push(response(202, { ...published, state: 'pending' }))
    assert.equal((await client.confirm(first).result).attribution, 'unknown')
    queue.push(response(200, { post: { ...published, revision: 2 } }))
    const { draft } = success(await client.inspectOriginal(first).result)
    assert.ok(draft)
    assert.equal(success(draft).post?.revision, 2)
    queue.push(kind ? fault(409, 'conflict', { kind }) : fault(404, 'not_found'))
    const outcome = await client.confirm(first).result
    assert.equal(outcome.attribution, expected)
    assert.deepEqual(await client.confirm(first).result, outcome)
    assert.equal(requests.length, 3)
  }
})

test('首提未知不能借当前草稿换成新动作；原键归因后才操作已保存版本', async () => {
  const { client, queue, requests } = fixture()
  const first = success(client.prepareFirstPost(caption, action('anchor')))
  queue.push(new Error('lost'))
  assert.equal((await client.confirm(first).result).attribution, 'unknown')
  queue.push(response(200, { ...author, state: 'reviewUnavailable', category: caption.category, body: caption.body, imageIds: [], revisionDraft: { draftId: caption.draftId } }))
  const detail = success(await client.myPost('p1').result)
  failed(prepareAuthorRetry(client, detail, action('replacement')), 'CONFLICT')
  queue.push(fault(503, 'service_unavailable', { kind: 'review_unavailable', issues: [{ field: 'body', reason: 'unavailable' }] }))
  assert.equal((await client.confirm(first).result).attribution, 'rejected')
  failed(client.prepareFirstPost(caption, action('replacement')), 'CONFLICT')
  success(prepareAuthorRetry(client, detail, action('new-revision')))
  assert.equal(requests.length, 3)
})

test('不接受重提旧版 200、异常头或错修订；原句柄不可转到第二个客户端', async () => {
  const f = fixture()
  const { client, requests, queue } = f
  const revision = success(client.prepareRevision('p1', { mode: 'retryUnchanged', expectedRevision: 1 }, action('version')))
  assert.equal((await createHubR7Community(f.options).confirm(revision).result).attribution, 'not-sent')
  queue.push(response(200, { ...published, revision: 3 }), response(200, { ...published, revision: 2 }, { 'cache-control': 'no-store' }), response(200, { ...published, revision: 2 }))
  assert.equal((await client.confirm(revision).result).attribution, 'unknown')
  assert.equal((await client.confirm(revision).result).attribution, 'unknown')
  assert.equal((await client.confirm(revision).result).attribution, 'confirmed')
  assert.equal(requests.length, 3)
  assert.ok(requests.every(request => request.headers['Idempotency-Key'] === 'version'))
})

test('会话变化和显式取消会中断任务；前一代授权、回包和作者详情不能重用', async () => {
  const f = fixture()
  const { client, queue, requests } = f
  queue.push(response(200, author))
  const old = success(await client.myPost('p1').result)
  const slow = deferred()
  queue.push(slow.promise)
  const read = client.mine()
  f.change('member')
  slow.respond(response(200, page([author])))
  failed(await read.result, 'SESSION_CHANGED')
  assert.equal(f.cancels(), 1)
  failed(prepareAuthorRemoval(client, old, action('old')), 'SESSION_CHANGED')
  const ready = success(client.prepareFirstPost(caption, action('ready')))
  f.change('member')
  assert.equal((await client.confirm(ready).result).attribution, 'not-sent')
  assert.equal(client.discardUnsent(ready), true)
  const slowWrite = deferred()
  queue.push(slowWrite.promise)
  const task = client.confirm(success(client.prepareFirstPost(caption, action('again'))))
  task.cancel()
  slowWrite.respond(response(201, published))
  assert.equal((await task.result).attribution, 'unknown')
  assert.equal(f.cancels(), 2)
  assert.equal(requests.length, 3)
})

test('401 仅清当前会话；缺配置、权威或会话确认闭锁，不再发游客请求', async () => {
  const f = fixture()
  const { client, queue, requests } = f
  queue.push(fault(401, 'unauthorized', null, { 'WWW-Authenticate': 'Bearer' }))
  failed(await client.list().result, 'AUTH_REQUIRED')
  failed(await client.list().result, 'UNAVAILABLE')
  assert.equal(f.invalidations(), 1)
  for (const options of [{ ...f.options, origin: '' }, { ...f.options, environment: 'other' }, { ...f.options, app: 'other' }, { origin, app: 'precision-speed', environment: 'test' }]) {
    const foreign = createHubR7Community(options)
    failed(await foreign.list().result, 'UNAVAILABLE')
    failed(foreign.prepareFirstPost(caption, action('x')), 'UNAVAILABLE')
  }
  assert.equal(requests.length, 1)
})

test('429 等待 Retry-After；回复审核暂不可用同键再确认；七天边界不发', async () => {
  const f = fixture()
  const { client, queue, requests } = f
  const replyAction = success(client.prepareReply('p1', { body: '回复' }, action('reply')))
  queue.push(fault(429, 'too_many_requests', null, { 'Retry-After': '12' }))
  const limited = await client.confirm(replyAction).result
  assert.ok(limited.attribution === 'rejected')
  assert.equal(limited.error.retryAfterSeconds, 12)
  assert.equal((await client.confirm(replyAction).result).attribution, 'not-sent')
  f.setNow(time + 12000)
  queue.push(fault(503, 'service_unavailable', { kind: 'review_unavailable', issues: [{ field: 'body', reason: 'unavailable' }] }))
  const review = await client.confirm(replyAction).result
  assert.ok(review.attribution === 'rejected')
  assert.equal(review.error.code, 'REVIEW_UNAVAILABLE')
  f.setNow(time + window)
  const expired = await client.confirm(replyAction).result
  assert.ok(expired.attribution === 'not-sent')
  assert.equal(expired.error.code, 'REQUEST_EXPIRED')
  assert.equal(requests.length, 2)
})

test('回复和删帖超时只查原目标；坏回包、未标审核 503 与确定驳回不混认', async () => {
  const { client, queue, requests } = fixture()
  const deletion = success(client.prepareDeletePost('p1', { expectedRevision: 1, unpublishedOnly: true }, action('delete')))
  queue.push(response(200, true))
  assert.equal((await client.confirm(deletion).result).attribution, 'unknown')
  queue.push(fault(404, 'not_found'))
  const { author } = success(await client.inspectOriginal(deletion).result)
  assert.ok(author)
  failed(author, 'NOT_FOUND')
  assert.equal(requests[0].url, `${root}/posts/p1`)
  assert.equal(requests[0].headers['X-Expected-Revision'], '1')
  const replying = success(client.prepareReply('p1', { body: reply.body }, action('reply')))
  queue.push(fault(503, 'service_unavailable'), response(200, { ...summary, body: caption.body, revision: 1 }), response(200, page([reply])))
  assert.equal((await client.confirm(replying).result).attribution, 'unknown')
  const { parent, replies } = success(await client.inspectOriginal(replying).result)
  assert.ok(parent?.ok && replies?.ok)
  failed(client.prepareReply('p1', { body: reply.body }, action('replacement')), 'CONFLICT')
  const first = success(client.prepareFirstPost(caption, action('rejected')))
  queue.push(fault(422, 'content_rejected', { issues: [{ field: 'body', reason: 'rejected' }] }))
  const rejected = await client.confirm(first).result
  assert.ok(rejected.attribution === 'rejected')
  assert.deepEqual(rejected.error, { code: 'CONTENT_REJECTED', retryable: false, status: 422, issues: [{ field: 'body', reason: 'rejected' }] })
})
