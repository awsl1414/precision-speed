import type { CloudErrorCode } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区 CloudBase 替身共用 Node 原生测试运行器。
import { test } from 'node:test'
import { createCloudbaseModerationStore } from '../../server/adapters/cloudbase/business/moderation-store.ts'
import { moderationCaseId } from '../../server/modules/moderation/index.ts'
import { dayMs, moderationFixture } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof moderationFixture>>
type RouteResult = Awaited<ReturnType<Fixture['reader']['send']>>

function expectFailure(result: RouteResult, code: CloudErrorCode) {
  assert.deepEqual(result, { ok: false, error: { code, retryable: code === 'UNAVAILABLE' } })
}

async function reportTarget(fixture: Fixture, targetType: 'post' | 'reply', targetId: string, reporter = fixture.reader) {
  const request = reporter.request('community.report', { targetType, targetId, reason: 'other' }, `report-${targetType}-${targetId}`)
  const result = await reporter.send(request)
  assert.ok(result.ok && 'result' in result.data)
  assert.equal(result.data.result, 'submitted')
  return { request, reportId: result.data.reportId }
}

test('V1 举报识别写入确认并逐次核对维护角色，错误和投影不回传内部标识', async () => {
  const fixture = await moderationFixture()
  const { seedPost, reader, author, maintainer, recordsIn, seed } = fixture
  seedPost('legacy-post')
  const { request, reportId } = await reportTarget(fixture, 'post', 'legacy-post')
  const submission = { ok: true, data: { result: 'submitted', reportId } }
  assert.deepEqual(await reader.send(request), submission)
  assert.deepEqual(await reader.send({ ...request, mutation: fixture.mutation('new-report') }), {
    ok: true,
    data: { result: 'duplicate', reportId },
  })
  expectFailure(await reader.send({ ...request, input: { ...request.input, reason: 'spam' } }), 'CONFLICT')
  expectFailure(await reader.send({ v: 1, op: request.op, input: request.input, mutation: request.mutation, openId: reader.context.openId }), 'AUTH_REQUIRED')
  expectFailure(await author.send({ ...request, sessionToken: author.token }), 'FORBIDDEN')
  assert.deepEqual(await reader.send({ ...request, mutation: fixture.mutation('invalid-input'), input: { ...request.input, reason: 'invalid' } }), {
    ok: false,
    error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'reason', reason: 'invalid' }] },
  })
  assert.deepEqual(await reader.send(reader.request('community.report', request.input)), {
    ok: false,
    error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason: 'required' }] },
  })
  assert.deepEqual(await maintainer.send(maintainer.request('moderation.report', { reportId }, 'unexpected')), {
    ok: false,
    error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason: 'unexpected_mutation' }] },
  })

  const detailRequest = maintainer.request('moderation.report', { reportId })
  expectFailure(await reader.send({ ...detailRequest, OPENID: maintainer.context.openId }), 'AUTH_REQUIRED')
  expectFailure(await reader.send({ ...detailRequest, sessionToken: reader.token }), 'FORBIDDEN')
  expectFailure(await reader.send(reader.request('moderation.reports', {})), 'FORBIDDEN')
  expectFailure(await reader.send(reader.request('moderation.takeDown', { reportId, expectedTargetRevision: 1 }, 'unauthorized')), 'FORBIDDEN')
  const freshService = fixture.makeModerationService()
  assert.deepEqual(await maintainer.send(detailRequest, freshService), {
    ok: true,
    data: {
      reportId,
      targetType: 'post',
      preview: '旧版纯文字帖子',
      reason: 'other',
      reportedAtMs: fixture.now(),
      state: 'pending',
      postId: 'legacy-post',
      category: 'networkExperience',
      title: '旧版纯文字帖子',
      body: '网络体验正文',
      targetRevision: 1,
      imageIds: [],
    },
  })
  seed('maintainers', maintainer.actor.userId, { enabled: false })
  expectFailure(await maintainer.send(detailRequest), 'FORBIDDEN')
  assert.equal(recordsIn('reports').length, 1)
  assert.equal(recordsIn('report_cases').length, 1)
  assert.equal(recordsIn('moderation_actions').length, 0)
})

test('举报组合索引固定上界并按时间和键扫描，跨过 SDK 100 条上限', async () => {
  const fixture = await moderationFixture()
  const { database, now, seed, maintainer, queries, operations } = fixture
  const store = createCloudbaseModerationStore(() => database)
  const time = now()
  const target = { targetType: 'post', targetId: 'legacy-post' } as const
  const caseId = moderationCaseId(target)
  seed('report_cases', caseId, { ...target, preview: '核查摘要', state: 'pending', targetRevision: 1 })
  const rows = Array.from({ length: 212 }, (_, index) => {
    const id = index.toString(16).padStart(64, '0')
    const reportedAtMs = index === 210 ? time + 1 : index < 25 ? time - 1 : time
    seed('reports', id, { ...target, reason: 'spam', reporterId: `reporter-${index}`, reportedAtMs })
    return [reportedAtMs, id] as const
  })
  const expected = rows.filter(([at]) => at <= time).reverse()
  const first = await store.scanReports({ asOfMs: time, after: null, limit: 205 })
  assert.deepEqual(first, { tuples: expected.slice(0, 205), hasMore: true })
  const second = await store.scanReports({ asOfMs: time, after: first.tuples[204], limit: 205 })
  assert.deepEqual(second, { tuples: expected.slice(205), hasMore: false })
  assert.deepEqual(queries.map(query => query.limit), [100, 100, 6, 100])
  for (const query of queries) {
    assert.equal(query.collection, 'reports')
    assert.deepEqual(query.order, [['reportedAtMs', 'desc'], ['_id', 'desc']])
    assert.deepEqual(query.projection, { _id: true, reportedAtMs: true })
  }

  const firstPage = await maintainer.send(maintainer.request('moderation.reports', { state: 'pending', limit: 2 }))
  assert.ok(firstPage.ok && 'items' in firstPage.data && firstPage.data.nextCursor)
  assert.deepEqual(firstPage.data.items.map(item => item.reportId), expected.slice(0, 2).map(([, id]) => id))
  assert.equal(firstPage.data.asOfMs, time)
  assert.equal(operations.filter(({ collection, id }) => String(collection) === 'report_cases' && id === caseId).length, 1)
  const nextRequest = maintainer.request('moderation.reports', { state: 'pending', limit: 2, cursor: firstPage.data.nextCursor })
  const nextPage = await maintainer.send(nextRequest)
  assert.ok(nextPage.ok && 'items' in nextPage.data)
  assert.deepEqual(nextPage.data.items.map(item => item.reportId), expected.slice(2, 4).map(([, id]) => id))
  expectFailure(await maintainer.send(nextRequest, fixture.makeModerationService({ ...maintainer.context, environmentId: 'other-env' })), 'CURSOR_INVALID')
})

test('父帖下架即时屏蔽旧版回复，维护读取子回复独立案件并按证据期限过滤', async () => {
  const fixture = await moderationFixture()
  const { community, maintainer, other, seedPost, seedReply, recordsIn, now, advance } = fixture
  seedPost('legacy-post', { revision: 3, replyCount: 1 })
  seedReply('legacy-reply', 'legacy-post')
  const parent = await reportTarget(fixture, 'post', 'legacy-post')
  const child = await reportTarget(fixture, 'reply', 'legacy-reply')
  const action = maintainer.request('moderation.takeDown', { reportId: parent.reportId, expectedTargetRevision: 3 }, 'take-down-parent')
  const at = now()
  const committed = { ok: true, data: { reportId: parent.reportId, state: 'processed', outcome: 'takenDown', processedAtMs: at } }
  assert.deepEqual(await maintainer.send(action), committed)
  assert.deepEqual(await maintainer.send(action), committed)
  assert.deepEqual(await fixture.reader.send(parent.request), { ok: true, data: { result: 'submitted', reportId: parent.reportId } })
  assert.deepEqual(await fixture.reader.send({ ...parent.request, mutation: fixture.mutation('duplicate-closed') }), {
    ok: true,
    data: { result: 'duplicate', reportId: parent.reportId },
  })
  assert.equal(recordsIn('posts')[0].state, 'takenDown')
  assert.equal(recordsIn('posts')[0].replyCount, 0)
  assert.equal(recordsIn('posts')[0].revision, 4)
  assert.equal(recordsIn('replies')[0].state, 'published')
  assert.equal(recordsIn('moderation_actions').length, 1)
  assert.equal(recordsIn('work_items').length, 1)
  assert.deepEqual(await community.list({}), { items: [], nextCursor: null, asOfMs: at })
  await assert.rejects(community.post({ postId: 'legacy-post' }), { code: 'NOT_FOUND' })
  await assert.rejects(community.replies({ postId: 'legacy-post' }), { code: 'NOT_FOUND' })
  await assert.rejects(community.createReply({ postId: 'legacy-post', body: '新回复' }, other.actor, fixture.mutation('new-reply')), { code: 'NOT_FOUND' })
  expectFailure(await other.send({ ...child.request, sessionToken: other.token }), 'NOT_FOUND')
  const detail = await maintainer.send(maintainer.request('moderation.report', { reportId: child.reportId }))
  assert.ok(detail.ok && 'body' in detail.data)
  assert.equal(detail.data.state, 'pending')
  assert.equal(detail.data.body, '旧版纯文字回复')
  assert.equal(detail.data.targetRevision, 1)

  advance(30 * dayMs)
  const renewed = await fixture.open('maintainer', true)
  expectFailure(await renewed.send(renewed.request('moderation.report', { reportId: parent.reportId })), 'NOT_FOUND')
  const pending = await renewed.send(renewed.request('moderation.report', { reportId: child.reportId }))
  assert.ok(pending.ok && 'state' in pending.data)
  assert.equal(pending.data.state, 'pending')
})

test('下架事务回滚回复数、案件、审计、回执、清理队列和可选话题写入', async () => {
  let calls = 0
  const fixture = await moderationFixture({
    async stageRelatedEffects(tx, removal) {
      calls++
      const { targetId, targetRevision } = removal
      await tx.collection('topic_links').doc('example-link').set({ data: { targetId, targetRevision, state: 'closed' } })
      await tx.collection('topics').doc('example-topic').set({ data: { publicPostCount: 0 } })
    },
    async readEvidenceImageIds(context, evidence) {
      assert.equal(context.openId, 'trusted-maintainer')
      assert.equal(evidence.postId, 'legacy-post')
      assert.equal(evidence.targetRevision, 3)
      assert.deepEqual(evidence.imageIds, ['denied', 'allowed'])
      return ['allowed', 'unauthorized-by-post']
    },
  })
  const { seedPost, seed, maintainer, snapshot, operations, recordsIn, hooks, now } = fixture
  seedPost('legacy-post', { revision: 3, replyCount: 2, imageIds: ['denied', 'allowed'], topics: ['example-topic'] })
  seed('topic_links', 'example-link', { state: 'published' })
  seed('topics', 'example-topic', { publicPostCount: 1 })
  const { reportId } = await reportTarget(fixture, 'post', 'legacy-post')
  const detail = await maintainer.send(maintainer.request('moderation.report', { reportId }))
  assert.ok(detail.ok && 'imageIds' in detail.data)
  assert.deepEqual(detail.data.imageIds, ['allowed'])
  const action = maintainer.request('moderation.takeDown', { reportId, expectedTargetRevision: 3 }, 'take-down')
  const before = snapshot()
  for (const failingCollection of ['work_items', 'mutation_receipts']) {
    hooks.operation = ({ collection, operation, transactional }) => {
      if (String(collection) === failingCollection && operation === 'add') {
        assert.equal(transactional, true)
        throw new Error('private SDK diagnostic')
      }
    }
    expectFailure(await maintainer.send(action), 'UNAVAILABLE')
    assert.deepEqual(snapshot(), before)
  }
  hooks.operation = undefined
  expectFailure(await maintainer.send({
    ...action,
    input: { reportId, expectedTargetRevision: 2 },
  }), 'CONFLICT')
  assert.deepEqual(snapshot(), before)

  const start = operations.length
  const at = now()
  assert.deepEqual(await maintainer.send(action), {
    ok: true,
    data: { reportId, state: 'processed', outcome: 'takenDown', processedAtMs: at },
  })
  assert.equal(calls, 3)
  const changes = operations.slice(start).filter(entry => entry.operation !== 'get')
  assert.deepEqual(changes.map(entry => entry.collection), ['posts', 'topic_links', 'topics', 'work_items', 'report_cases', 'moderation_actions', 'mutation_receipts'])
  assert.ok(changes.every(entry => entry.transactional))
  const enqueues = operations.filter(entry => String(entry.collection) === 'work_items' && entry.operation === 'add')
  assert.equal(enqueues.length, 3)
  assert.equal(new Set(enqueues.map(entry => entry.id)).size, 1)
  assert.deepEqual(recordsIn('work_items'), [{
    _id: enqueues[0].id,
    kind: 'moderation.cleanup',
    entityId: moderationCaseId({ targetType: 'post', targetId: 'legacy-post' }),
    targetType: 'post',
    targetId: 'legacy-post',
    revision: 3,
    attempt: 1,
    state: 'pending',
    nextRunAtMs: at + dayMs,
    processedAtMs: at,
    evidencePurgeAtMs: at + 30 * dayMs,
  }])
  assert.equal(recordsIn('posts')[0].replyCount, 0)
  assert.deepEqual(recordsIn('posts')[0].imageIds, ['denied', 'allowed'])
  assert.equal(recordsIn('topics')[0].publicPostCount, 0)
  assert.equal(recordsIn('report_cases')[0].state, 'processed')
  assert.equal(recordsIn('moderation_actions')[0].actorId, maintainer.actor.userId)
  assert.equal(recordsIn('moderation_actions')[0].requestId, action.mutation?.requestId)
  assert.equal(recordsIn('mutation_receipts').filter(record => record.result === 'processed').length, 1)
})

test('并发举报和两条维护确认共用一个案件，回复可见数只扣一次', async () => {
  const fixture = await moderationFixture()
  const { maintainer, reader, seedPost, seedReply, scopes, recordsIn } = fixture
  seedPost('legacy-post', { replyCount: 1 })
  seedReply('legacy-reply', 'legacy-post')
  const input = { targetType: 'reply', targetId: 'legacy-reply', reason: 'spam' } as const
  const request = reader.request('community.report', input, 'simultaneous')
  const start = scopes.rollbacks
  const [a, b] = await Promise.all([reader.send(request), reader.send(request)])
  assert.ok(a.ok && 'reportId' in a.data)
  assert.deepEqual(a, b)
  const other = await reportTarget(fixture, 'reply', 'legacy-reply', fixture.other)
  assert.notEqual(other.reportId, a.data.reportId)
  assert.equal(recordsIn('reports').length, 2)
  assert.equal(recordsIn('report_cases').length, 1)

  const [first, second] = await Promise.all([a.data.reportId, other.reportId].map(reportId => maintainer.send(
    maintainer.request('moderation.takeDown', { reportId, expectedTargetRevision: 1 }, `take-down-${reportId}`),
  )))
  assert.ok(first.ok && 'processedAtMs' in first.data)
  assert.ok(second.ok && 'processedAtMs' in second.data)
  assert.equal(first.data.outcome, 'takenDown')
  assert.equal(second.data.outcome, 'takenDown')
  assert.equal(first.data.processedAtMs, second.data.processedAtMs)
  assert.ok(scopes.rollbacks >= start + 2)
  assert.equal(recordsIn('posts')[0].replyCount, 0)
  assert.equal(recordsIn('replies')[0].state, 'takenDown')
  assert.equal(recordsIn('moderation_actions').length, 1)
  assert.equal(recordsIn('work_items').length, 1)
  assert.equal(recordsIn('mutation_receipts').filter(record => record.result === 'processed').length, 2)
  assert.deepEqual((await fixture.community.replies({ postId: 'legacy-post' })).items, [])
})

test('作者删除同事务只关闭直接目标案件，冲突、错权和回执失败都保留案件', async () => {
  const fixture = await moderationFixture()
  const { community, author, reader, maintainer, seedPost, seedReply, recordsIn, hooks, snapshot, now, advance } = fixture
  seedPost('legacy-post', { revision: 2, replyCount: 1 })
  seedReply('legacy-reply', 'legacy-post')
  const parent = await reportTarget(fixture, 'post', 'legacy-post')
  const child = await reportTarget(fixture, 'reply', 'legacy-reply')
  const input = { postId: 'legacy-post', expectedRevision: 2 }
  const request = fixture.mutation('author-delete')
  const before = snapshot()
  await assert.rejects(community.deletePost(input, reader.actor, request), { code: 'NOT_FOUND' })
  await assert.rejects(community.deletePost({ ...input, expectedRevision: 1 }, author.actor, request), { code: 'CONFLICT' })
  await assert.rejects(community.deleteReply({ replyId: 'legacy-reply' }, reader.actor, fixture.mutation('not-owner')), { code: 'NOT_FOUND' })
  assert.deepEqual(snapshot(), before)

  hooks.operation = ({ collection, operation }) => {
    if (collection === 'mutation_receipts' && operation === 'add') {
      throw new Error('author deletion receipt unavailable')
    }
  }
  await assert.rejects(community.deletePost(input, author.actor, request), { code: 'UNAVAILABLE' })
  assert.deepEqual(snapshot(), before)
  hooks.operation = undefined
  advance(1)
  const at = now()
  let committed: readonly string[] = []
  hooks.beforeCommit = (written) => {
    committed = written
  }
  assert.deepEqual(await community.deletePost(input, author.actor, request), { removed: true })
  assert.deepEqual(committed.map(key => key.split('/')[0]), ['report_cases', 'posts', 'mutation_receipts'])
  assert.deepEqual(await community.deletePost(input, author.actor, request), { removed: true })
  const cases = () => Object.fromEntries(recordsIn('report_cases').map(record => [String(record.targetId), record]))
  assert.equal(recordsIn('posts')[0].deletedAtMs, at)
  assert.equal(recordsIn('posts')[0].replyCount, 0)
  assert.equal(cases()['legacy-post'].targetRevision, 2)
  assert.equal(cases()['legacy-post'].outcome, 'targetRemoved')
  assert.equal(cases()['legacy-post'].processedAtMs, at)
  assert.equal(cases()['legacy-reply'].state, 'pending')
  advance(1)
  assert.deepEqual(await maintainer.send(maintainer.request('moderation.takeDown', { reportId: parent.reportId, expectedTargetRevision: 2 }, 'after-delete')), {
    ok: true,
    data: { reportId: parent.reportId, state: 'processed', outcome: 'targetRemoved', processedAtMs: at },
  })
  assert.equal(recordsIn('moderation_actions').length, 0)
  assert.deepEqual(await community.deleteReply({ replyId: 'legacy-reply' }, author.actor, fixture.mutation('delete-reply')), { removed: true })
  assert.deepEqual(committed.map(key => key.split('/')[0]), ['report_cases', 'replies', 'mutation_receipts'])
  assert.equal(cases()['legacy-reply'].targetRevision, 1)
  assert.equal(cases()['legacy-reply'].outcome, 'targetRemoved')
  const detail = await maintainer.send(maintainer.request('moderation.report', { reportId: child.reportId }))
  assert.ok(detail.ok && 'body' in detail.data)
  assert.equal(detail.data.body, '旧版纯文字回复')
})

test('作者删除与维护下架竞争保留首个已提交结论', async () => {
  const fixture = await moderationFixture()
  const { community, author, maintainer, seedPost, scopes, recordsIn } = fixture
  seedPost('legacy-post')
  const { reportId } = await reportTarget(fixture, 'post', 'legacy-post')
  const start = scopes.rollbacks
  const [deletion, takedown] = await Promise.allSettled([
    community.deletePost({ postId: 'legacy-post', expectedRevision: 1 }, author.actor, fixture.mutation('delete')),
    maintainer.send(maintainer.request('moderation.takeDown', { reportId, expectedTargetRevision: 1 }, 'take-down')),
  ])
  assert.ok(scopes.rollbacks > start)
  assert.ok(takedown.status === 'fulfilled' && takedown.value.ok && 'processedAtMs' in takedown.value.data)
  if (deletion.status === 'fulfilled') {
    assert.equal(takedown.value.data.outcome, 'targetRemoved')
    assert.equal(recordsIn('posts')[0].state, 'deleted')
    assert.equal(recordsIn('moderation_actions').length, 0)
    assert.equal(recordsIn('work_items').length, 0)
  }
  else {
    assert.equal(deletion.reason.code, 'CONFLICT')
    assert.equal(takedown.value.data.outcome, 'takenDown')
    assert.equal(recordsIn('posts')[0].state, 'takenDown')
    assert.equal(recordsIn('moderation_actions').length, 1)
    assert.equal(recordsIn('work_items').length, 1)
    await community.deletePost({ postId: 'legacy-post', expectedRevision: 2 }, author.actor, fixture.mutation('delete-after-take-down'))
  }
  assert.equal(recordsIn('report_cases')[0].outcome, takedown.value.data.outcome)
  assert.equal(recordsIn('report_cases')[0].processedAtMs, takedown.value.data.processedAtMs)
})

test('作者删除与首次举报竞争时，删除目标不会留下待处理案件', async () => {
  const fixture = await moderationFixture()
  const { community, author, reader, seedPost, scopes, recordsIn } = fixture
  seedPost('legacy-post')
  const start = scopes.rollbacks
  const [, submission] = await Promise.all([
    community.deletePost({ postId: 'legacy-post', expectedRevision: 1 }, author.actor, fixture.mutation('delete')),
    reader.send(reader.request('community.report', { targetType: 'post', targetId: 'legacy-post', reason: 'spam' }, 'first-report')),
  ])
  assert.ok(scopes.rollbacks > start)
  assert.equal(recordsIn('posts')[0].state, 'deleted')
  if (submission.ok) {
    assert.equal(recordsIn('reports').length, 1)
    assert.equal(recordsIn('report_cases').length, 1)
    assert.equal(recordsIn('report_cases')[0].outcome, 'targetRemoved')
  }
  else {
    expectFailure(submission, 'NOT_FOUND')
    assert.deepEqual(recordsIn('reports'), [])
    assert.deepEqual(recordsIn('report_cases'), [])
  }
})
