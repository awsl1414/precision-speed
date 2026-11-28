import type { PostRecord } from '../../server/modules/community/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 与同仓的固定契约用例共用 Node 原生测试运行器。
import { test } from 'node:test'
import { communityDraftPostId } from '../../server/modules/community/index.ts'
import { author, dayMs, fixture, initialTime, reader } from './fixture.ts'

const draft = {
  draftId: 'draft-1',
  category: 'networkExperience',
  title: '网络体验',
  body: '文字正文',
  imageIds: [],
  topics: [],
}

function legacy(postId: string, values: Partial<PostRecord> = {}): PostRecord {
  return {
    postId,
    ownerId: author.userId,
    nickname: author.nickname,
    category: 'networkExperience',
    title: '旧帖',
    body: '旧帖正文',
    submittedAtMs: initialTime - 1,
    publishedAtMs: initialTime,
    revision: 1,
    state: 'published',
    replyCount: 0,
    ...values,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('校验分组、输入类型、字段字素长度及尚未支持的扩展字段', async () => {
  const { service, mutation, reviewCalls } = fixture()
  for (const [field, invalid, reason, issue = field] of [
    ['category', 'unknown', 'invalid'],
    ['title', ' \n  ', 'length'],
    ['title', '👨‍👩‍👧‍👦'.repeat(41), 'length'],
    ['title', 7, 'invalid'],
    ['body', '字'.repeat(1001), 'length'],
    ['body', '\uD800', 'invalid'],
    ['imageIds', ['image-1'], 'unsupported'],
    ['topics', [{ name: '话题' }], 'unsupported'],
    ['scoreEvidence', 'opaque', 'unsupported'],
    ['ownerId', reader.userId, 'unknown'],
    ['expectedRevision', 1, 'invalid', 'postId'],
  ] as const) {
    await assert.rejects(service.submitPost({ ...draft, [field]: invalid }, author, mutation('shape')), {
      code: 'BAD_REQUEST',
      issues: [{ field: issue, reason }],
    })
  }
  await assert.rejects(service.createReply({ postId: 'p', body: '👩‍🔧'.repeat(501) }, author, mutation('long-reply')), { code: 'BAD_REQUEST' })
  await assert.rejects(service.list({ limit: '20' }), { code: 'BAD_REQUEST' })
  await assert.rejects(service.list({ limit: 51 }), { code: 'BAD_REQUEST' })
  assert.deepEqual(reviewCalls, [])

  const title = '👨‍👩‍👧‍👦'.repeat(40)
  const body = 'é'.repeat(1000)
  const post = await service.submitPost({ ...draft, title: ` ${title}`, body: `${'e\u0301'.repeat(1000)}\n` }, author, mutation('max-post'))
  const detail = await service.post({ postId: post.postId })
  assert.equal(detail.title, title)
  assert.equal(detail.body, body)
  const reply = await service.createReply({ postId: post.postId, body: `  ${'👩‍🔧'.repeat(500)}  ` }, reader, mutation('max-reply'))
  assert.equal(reply.reply.body, '👩‍🔧'.repeat(500))
})

test('游客可读，只有当前作者收到 mine，公开投影裁剪原始记录字段', async () => {
  const { service, mutation, seed } = fixture()
  const stored = { ...legacy('legacy', { body: '字'.repeat(121) }), openId: 'private', internalReview: 'trace', ip: 'private' }
  seed(stored)
  const list = await service.list({})
  const summary = {
    postId: 'legacy',
    category: 'networkExperience',
    title: '旧帖',
    excerpt: `${'字'.repeat(120)}…`,
    nickname: author.nickname,
    publishedAtMs: initialTime,
    replyCount: 0,
    topics: [],
    moreTopics: false,
    imageCount: 0,
  }
  assert.deepEqual(list, { items: [summary], asOfMs: initialTime, nextCursor: null })
  assert.deepEqual(await service.post({ postId: 'legacy' }, author), { ...summary, body: stored.body, imageIds: [], revision: 1, mine: true })
  assert.equal(Object.hasOwn(await service.post({ postId: 'legacy' }, reader), 'mine'), false)
  await assert.rejects(service.submitPost(draft, undefined, mutation('no-auth')), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.createReply({ postId: 'legacy', body: '回复' }, undefined, mutation('no-auth')), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.deletePost({ postId: 'legacy', expectedRevision: 1 }, undefined, mutation('no-auth')), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.deleteReply({ replyId: 'none' }, undefined, mutation('no-auth')), { code: 'AUTH_REQUIRED' })

  const created = await service.createReply({ postId: 'legacy', body: '  旧帖回复  ' }, reader, mutation('reply'))
  const reply = { replyId: created.reply.replyId, body: '旧帖回复', nickname: reader.nickname, publishedAtMs: initialTime }
  assert.deepEqual(created, { reply: { ...reply, mine: true }, replyCount: 1 })
  assert.deepEqual((await service.replies({ postId: 'legacy' })).items, [reply])
  assert.deepEqual((await service.replies({ postId: 'legacy' }, reader)).items, [{ ...reply, mine: true }])
  assert.deepEqual((await service.replies({ postId: 'legacy' }, author)).items, [reply])
})

test('审核中或已下架帖子保持不公开，带扩展内容的旧数据明确拒绝裁剪或删除', async () => {
  const { service, mutation, seed, snapshot } = fixture({ staleIndex: true })
  seed(legacy('waiting', { state: 'pending' }))
  seed(legacy('taken-down', { state: 'takenDown' }))
  assert.deepEqual((await service.list({})).items, [])
  await assert.rejects(service.post({ postId: 'waiting' }, author), { code: 'NOT_FOUND' })
  await assert.rejects(service.replies({ postId: 'taken-down' }, author), { code: 'NOT_FOUND' })
  seed(legacy('rich', { topics: [{ name: '待接入话题' }] }))
  const unsupported = { code: 'BAD_REQUEST', issues: [{ field: 'postId', reason: 'unsupported' }] }
  await assert.rejects(service.post({ postId: 'rich' }), unsupported)
  await assert.rejects(service.deletePost({ postId: 'rich', expectedRevision: 1 }, author, mutation('extended')), unsupported)
  assert.equal(snapshot().posts.get('rich')?.state, 'published')
})

test('标题和正文通过审核前对访客和作者均不可读，发布时间取通过后的服务器时间', async () => {
  const bodyReview = deferred<'pass'>()
  const bodyStarted = deferred<void>()
  const { service, mutation, advance, reviewCalls } = fixture({
    async reviewText(actor, input) {
      assert.equal(actor, author)
      if (input.kind === 'postBody') {
        assert.equal(input.text, '文字正文')
        bodyStarted.resolve()
        return bodyReview.promise
      }
      return 'pass'
    },
  })
  const postId = communityDraftPostId(author.userId, draft.draftId)
  const original = mutation('submit')
  const create = service.submitPost({ ...draft, body: `  ${draft.body}\n` }, author, original)
  await bodyStarted.promise
  assert.deepEqual(await service.list({}), { items: [], asOfMs: initialTime, nextCursor: null })
  await assert.rejects(service.post({ postId }, author), { code: 'NOT_FOUND' })
  advance(1250)
  bodyReview.resolve('pass')
  const result = await create
  assert.deepEqual(result, { postId, revision: 1, state: 'published', submittedAtMs: initialTime, publishedAtMs: initialTime + 1250 })
  assert.deepEqual(await service.submitPost(draft, author, original), result)
  assert.deepEqual(reviewCalls, ['postTitle', 'postBody'])
})

test('审核拒绝和异常保留私有版本，版本化主动重提成功后才公开', async () => {
  let verdict: 'rejected' | 'error' | 'pass' = 'rejected'
  const { service, mutation, snapshot } = fixture({
    async reviewText(_actor, check) {
      if (check.kind === 'postBody' && verdict === 'error') {
        throw new Error('upstream secret')
      }
      return check.kind === 'postTitle' && verdict === 'rejected' ? 'rejected' : 'pass'
    },
  })
  const original = mutation('rejected')
  const postId = communityDraftPostId(author.userId, draft.draftId)
  await assert.rejects(service.submitPost(draft, author, original), {
    code: 'CONTENT_REJECTED',
    retryable: false,
    issues: [{ field: 'title', reason: 'rejected' }],
  })
  assert.equal(snapshot().posts.get(postId)?.state, 'rejected')
  await assert.rejects(service.post({ postId }, author), { code: 'NOT_FOUND' })
  await assert.rejects(service.submitPost({ ...draft, title: '另一负载' }, author, original), { code: 'CONFLICT' })
  await assert.rejects(service.submitPost({ ...draft, postId, expectedRevision: 1 }, reader, mutation('foreign')), { code: 'NOT_FOUND' })

  verdict = 'error'
  await assert.rejects(service.submitPost({ ...draft, postId, expectedRevision: 1 }, author, mutation('retry')), {
    code: 'REVIEW_UNAVAILABLE',
    retryable: true,
    issues: [{ field: 'body', reason: 'unavailable' }],
  })
  assert.equal(snapshot().posts.get(postId)?.revision, 2)
  assert.equal(snapshot().posts.get(postId)?.state, 'reviewUnavailable')
  assert.deepEqual((await service.list({})).items, [])
  verdict = 'pass'
  await assert.rejects(service.submitPost({ ...draft, postId, expectedRevision: 1 }, author, mutation('stale')), { code: 'CONFLICT' })
  const published = await service.submitPost({ ...draft, postId, expectedRevision: 2 }, author, mutation('pass'))
  assert.equal(published.revision, 3)
  assert.deepEqual(await service.submitPost(draft, author, original), published)
  assert.equal((await service.post({ postId })).revision, 3)
})

test('同一草稿和同一请求号并发提交只创建一次，其他负载被拒绝', async () => {
  const { service, mutation, snapshot, conflicts } = fixture()
  const request = mutation('same-request')
  const [first, second, third] = await Promise.all([
    service.submitPost(draft, author, request),
    service.submitPost(draft, author, request),
    service.submitPost(draft, author, mutation('same-draft')),
  ])
  assert.deepEqual(first, second)
  assert.deepEqual(first, third)
  assert.equal(snapshot().posts.size, 1)
  assert.ok(conflicts() > 0)
  await assert.rejects(service.submitPost({ ...draft, body: '不同正文' }, author, request), { code: 'CONFLICT' })
  await assert.rejects(service.submitPost({ ...draft, draftId: 'different-draft' }, author, request), { code: 'CONFLICT' })
  await assert.rejects(service.submitPost({ ...draft, body: '不同正文' }, author, mutation('different-request')), { code: 'CONFLICT' })
  assert.notEqual((await service.submitPost(draft, reader, request)).postId, first.postId)

  const racing = mutation('racing-payloads')
  const outcomes = await Promise.allSettled(['different-a', 'different-b'].map(draftId => service.submitPost({ ...draft, draftId }, author, racing)))
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1)
  const failure = outcomes.find(outcome => outcome.status === 'rejected')
  assert.equal(failure?.reason.code, 'CONFLICT')
  assert.equal(snapshot().posts.size, 3)
})

test('审核异常的回复不产生公开内容，同请求原样重试可恢复，拒绝结果可重放', async () => {
  let replyVerdict: 'unavailable' | 'pass' | 'rejected' = 'unavailable'
  const { service, mutation, advance, reviewCalls, seed } = fixture({
    async reviewText(_actor, input) {
      assert.equal(input.kind, 'replyBody')
      return replyVerdict
    },
  })
  seed(legacy('parent'))
  const input = { postId: 'parent', body: '回复正文' }
  const unavailable = mutation('unavailable')
  await assert.rejects(service.createReply(input, reader, unavailable), { code: 'REVIEW_UNAVAILABLE', retryable: true })
  assert.deepEqual((await service.replies({ postId: 'parent' })).items, [])
  await assert.rejects(service.createReply({ ...input, body: '不同回复' }, reader, unavailable), { code: 'CONFLICT' })
  advance(91)
  replyVerdict = 'pass'
  const result = await service.createReply({ ...input, body: ' 回复正文\n' }, reader, unavailable)
  assert.equal(result.reply.publishedAtMs, initialTime + 91)
  assert.equal(result.replyCount, 1)
  assert.deepEqual(await service.createReply(input, reader, unavailable), result)

  replyVerdict = 'rejected'
  const rejected = mutation('rejected')
  await assert.rejects(service.createReply(input, reader, rejected), { code: 'CONTENT_REJECTED', issues: [{ field: 'body', reason: 'rejected' }] })
  replyVerdict = 'pass'
  await assert.rejects(service.createReply(input, reader, rejected), { code: 'CONTENT_REJECTED' })
  assert.equal(reviewCalls.length, 3)
  assert.equal((await service.post({ postId: 'parent' })).replyCount, 1)
})

test('请求的七天窗口和未来五分钟边界由服务器校验，回执保留三十天', async () => {
  const { service, snapshot } = fixture()
  await assert.rejects(service.submitPost(draft, author, { requestId: 'old', startedAtMs: initialTime - 7 * dayMs }), { code: 'REQUEST_EXPIRED' })
  await assert.rejects(service.submitPost(draft, author, { requestId: 'future', startedAtMs: initialTime + 300_001 }), { code: 'REQUEST_EXPIRED' })
  await assert.rejects(service.submitPost(draft, author, { requestId: 'invalid', startedAtMs: Infinity }), { code: 'BAD_REQUEST' })
  const request = { requestId: 'boundary', startedAtMs: initialTime + 300_000 }
  await service.submitPost(draft, author, request)
  await assert.rejects(service.submitPost(draft, author, { ...request, startedAtMs: initialTime }), { code: 'CONFLICT' })
  assert.deepEqual([...snapshot().receipts.values()].map(({ purgeAtMs }) => purgeAtMs), [initialTime + 30 * dayMs])
})

test('本人删帖检查版本并立即隐藏仍存在的子回复', async () => {
  const { service, mutation, seed, snapshot } = fixture({ staleIndex: true })
  const postId = 'parent'
  seed(legacy(postId, { revision: 2 }))
  const replyInput = { postId, body: '回复' }
  const replyRequest = mutation('first-reply')
  const { reply } = await service.createReply(replyInput, reader, replyRequest)
  const deletion = { postId, expectedRevision: 2 }
  await assert.rejects(service.deletePost(deletion, reader, mutation('foreign')), { code: 'NOT_FOUND' })
  await assert.rejects(service.deletePost({ ...deletion, expectedRevision: 1 }, author, mutation('stale')), { code: 'CONFLICT' })
  const remove = mutation('remove')
  assert.deepEqual(await service.deletePost(deletion, author, remove), { removed: true })
  assert.deepEqual(await service.deletePost(deletion, author, remove), { removed: true })
  await assert.rejects(service.deletePost({ ...deletion, postId: 'other-post' }, author, remove), { code: 'CONFLICT' })
  assert.equal(snapshot().posts.get(postId)?.revision, 3)
  assert.equal(snapshot().replies.get(reply.replyId)?.state, 'published')
  assert.deepEqual((await service.list({})).items, [])
  await assert.rejects(service.post({ postId }, author), { code: 'NOT_FOUND' })
  await assert.rejects(service.replies({ postId }, reader), { code: 'NOT_FOUND' })
  await assert.rejects(service.createReply(replyInput, reader, replyRequest), { code: 'NOT_FOUND' })
})

test('删父帖抢在审核中的新回复前提交，后续回复写入无法穿透', async () => {
  const audit = deferred<'pass'>()
  const started = deferred<void>()
  const { service, mutation, seed, snapshot } = fixture({
    async reviewText() {
      started.resolve()
      return audit.promise
    },
  })
  const postId = 'parent'
  seed(legacy(postId))
  const attempt = service.createReply({ postId, body: '竞争回复' }, reader, mutation('new'))
  await started.promise
  await service.deletePost({ postId, expectedRevision: 1 }, author, mutation('delete'))
  audit.resolve('pass')
  await assert.rejects(attempt, { code: 'NOT_FOUND' })
  assert.equal(snapshot().replies.size, 0)
  assert.equal(snapshot().posts.get(postId)?.replyCount, 0)
})

test('回复写入和删除都能在事务冲突后收敛，重复删回复只减一次', async () => {
  const { service, mutation, seed, snapshot, conflicts } = fixture({ staleIndex: true })
  const postId = 'parent'
  seed(legacy(postId))
  const replyInput = { postId, body: '回复一' }
  const request = mutation('reply-1')
  const [first, replay, second] = await Promise.all([
    service.createReply(replyInput, reader, request),
    service.createReply(replyInput, reader, request),
    service.createReply({ ...replyInput, body: '回复二' }, author, mutation('reply-2')),
  ])
  assert.equal(first.reply.replyId, replay.reply.replyId)
  assert.equal((await service.createReply(replyInput, reader, request)).replyCount, 2)
  assert.equal(snapshot().replies.size, 2)
  const deletion = { replyId: first.reply.replyId }
  await assert.rejects(service.deleteReply(deletion, author, mutation('foreign')), { code: 'NOT_FOUND' })

  const before = conflicts()
  const remove = mutation('remove')
  assert.deepEqual(await Promise.all([
    service.deleteReply(deletion, reader, remove),
    service.deleteReply(deletion, reader, remove),
    service.deleteReply(deletion, reader, mutation('remove-new')),
  ]), [{ removed: true }, { removed: true }, { removed: true }])
  assert.ok(conflicts() > before)
  assert.equal((await service.post({ postId })).replyCount, 1)
  assert.deepEqual((await service.replies({ postId })).items.map(({ replyId }) => replyId), [second.reply.replyId])
  await assert.rejects(service.createReply(replyInput, reader, request), { code: 'NOT_FOUND' })
})

test('回执写入失败会回滚回复及计数，同请求可安全重试', async () => {
  const { service, mutation, seed, snapshot, failNextReceipt } = fixture()
  const postId = 'parent'
  seed(legacy(postId))
  const input = { postId, body: '回复' }
  const request = mutation('retry-after-storage-failure')
  failNextReceipt()
  await assert.rejects(service.createReply(input, reader, request), { code: 'UNAVAILABLE', retryable: true })
  assert.equal(snapshot().replies.size, 0)
  assert.equal(snapshot().receipts.size, 0)
  assert.equal((await service.post({ postId })).replyCount, 0)
  assert.equal((await service.createReply(input, reader, request)).replyCount, 1)
})

test('帖子游标绑定首屏时间、筛选、读者与操作，按时间及主键倒序', async () => {
  const { service, seed, advance } = fixture()
  seed(legacy('a'))
  seed(legacy('b'))
  seed(legacy('c', { category: 'broadbandPlan' }))
  const first = await service.list({ category: 'networkExperience', limit: 1 }, author)
  assert.deepEqual(first.items.map(({ postId }) => postId), ['b'])
  assert.ok(first.nextCursor)
  const [payload] = first.nextCursor.split('.')
  assert.equal(Buffer.from(payload, 'base64url').toString('utf8').includes(author.userId), false)
  advance(20)
  seed(legacy('new', { publishedAtMs: initialTime + 20 }))
  const next = { category: 'networkExperience', limit: 1, cursor: first.nextCursor }
  const second = await service.list(next, author)
  assert.deepEqual(second.items.map(({ postId }) => postId), ['a'])
  assert.equal(second.nextCursor, null)
  assert.equal(second.asOfMs, initialTime)
  assert.deepEqual((await service.list({})).items.map(({ postId }) => postId), ['new', 'c', 'b', 'a'])
  await assert.rejects(service.list(next, reader), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.list(next), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.list({ ...next, category: 'broadbandPlan' }, author), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.replies({ postId: 'a', cursor: first.nextCursor }, author), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.list({ ...next, cursor: `${first.nextCursor}A` }, author), { code: 'CURSOR_INVALID' })
  advance(30 * 60 * 1000 - 20)
  await assert.rejects(service.list(next, author), { code: 'CURSOR_INVALID' })
})

test('扫描遇到成批不可见候选时按末次扫描位置前进', async () => {
  const { service, seed } = fixture({ staleIndex: true })
  seed(legacy('a'))
  for (const postId of ['b', 'c', 'd', 'e', 'f', 'g']) {
    seed(legacy(postId, { state: 'deleted' }))
  }
  const first = await service.list({ limit: 1 })
  assert.deepEqual(first.items, [])
  assert.ok(first.nextCursor)
  const second = await service.list({ limit: 1, cursor: first.nextCursor })
  assert.deepEqual(second.items.map(({ postId }) => postId), ['a'])
  assert.equal(second.nextCursor, null)
})

test('回复分页同毫秒按主键正序，列表查询中途删除父帖时拒绝返回结果', async () => {
  const reading = deferred<void>()
  const resume = deferred<void>()
  let pauseScan = false
  const { service, mutation, seed } = fixture({
    async beforeReplyScanReturn() {
      if (pauseScan) {
        reading.resolve()
        await resume.promise
      }
    },
  })
  const postId = 'parent'
  seed(legacy(postId))
  const results = await Promise.all(['a', 'b'].map(body => service.createReply({ postId, body }, reader, mutation(body))))
  const order = results.map(result => result.reply.replyId).sort()
  const first = await service.replies({ postId, limit: 1 })
  assert.ok(first.nextCursor)
  assert.deepEqual(first.items.map(({ replyId }) => replyId), order.slice(0, 1))
  const second = await service.replies({ postId, cursor: first.nextCursor })
  assert.deepEqual(second.items.map(({ replyId }) => replyId), order.slice(1))
  pauseScan = true
  const inFlight = service.replies({ postId })
  await reading.promise
  await service.deletePost({ postId, expectedRevision: 1 }, author, mutation('delete-while-reading'))
  resume.resolve()
  await assert.rejects(inFlight, { code: 'NOT_FOUND' })
})
