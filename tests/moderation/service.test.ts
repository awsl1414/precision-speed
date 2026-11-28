import type { ModerationDependencies } from '../../server/modules/moderation/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区服务共用 Node 原生测试运行器。
import { test } from 'node:test'
import { moderationCaseId } from '../../server/modules/moderation/index.ts'
import { dayMs, fixture, initialTime } from './fixture.ts'

const postTarget = { targetType: 'post', targetId: 'post' } as const
const postReport = { ...postTarget, reason: 'spam' }

test('可信微信身份每次校验，忽略客户端自报身份并拒绝举报自身、未公开或缺失的目标', async () => {
  const { service, author, reader, maintainer, seedPost, mutation, snapshot, revokeMaintainer } = await fixture()
  seedPost('post')
  seedPost('unpublished', { state: 'pending' })
  const request = mutation('create')
  await assert.rejects(service.submitReport(reader.context, postReport, request), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.submitReport(reader.context, postReport, request, author.token), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.submitReport(author.context, postReport, request, author.token), { code: 'FORBIDDEN' })
  for (const targetId of ['unpublished', 'missing']) {
    await assert.rejects(service.submitReport(reader.context, { ...postReport, targetId }, request, reader.token), { code: 'NOT_FOUND' })
  }
  const { reportId } = await service.submitReport(reader.context, postReport, request, reader.token)
  assert.equal(snapshot().reports.size, 1)

  await assert.rejects(service.reports(reader.context, { canModerate: true }, reader.token), { code: 'FORBIDDEN' })
  await assert.rejects(service.report(reader.context, { reportId }, maintainer.token), { code: 'AUTH_REQUIRED' })
  await assert.rejects(service.report(reader.context, { reportId }, reader.token), { code: 'FORBIDDEN' })
  await assert.rejects(service.takeDown(reader.context, { reportId, expectedTargetRevision: 1 }, request, reader.token), { code: 'FORBIDDEN' })
  assert.equal((await service.report(maintainer.context, { reportId }, maintainer.token)).state, 'pending')

  revokeMaintainer()
  await assert.rejects(service.reports(maintainer.context, {}, maintainer.token), { code: 'FORBIDDEN' })
  await assert.rejects(service.report(maintainer.context, { reportId }, maintainer.token), { code: 'FORBIDDEN' })
  await assert.rejects(service.takeDown(maintainer.context, { reportId, expectedTargetRevision: 1 }, request, maintainer.token), { code: 'FORBIDDEN' })
  assert.equal(snapshot().actions.size, 0)
})

test('同举报人并发只创建一条记录，原请求重放与新请求重复的响应均可重放', async () => {
  const { service, reader, seedPost, mutation, snapshot, conflicts, advance } = await fixture()
  seedPost('post')
  const a = mutation('a')
  const b = mutation('b')
  const [first, second] = await Promise.all([a, b].map(request => service.submitReport(reader.context, postReport, request, reader.token)))
  assert.deepEqual([first.result, second.result].sort(), ['duplicate', 'submitted'])
  assert.equal(first.reportId, second.reportId)
  assert.equal(snapshot().reports.size, 1)
  assert.equal(snapshot().cases.size, 1)
  assert.equal(snapshot().moderationReceipts.size, 2)
  assert.ok(conflicts() > 0)
  assert.deepEqual(await service.submitReport(reader.context, postReport, a, reader.token), first)
  assert.deepEqual(await service.submitReport(reader.context, postReport, b, reader.token), second)
  await assert.rejects(service.submitReport(reader.context, { ...postReport, reason: 'other' }, b, reader.token), { code: 'CONFLICT' })
  advance(dayMs)
  await assert.rejects(service.submitReport(reader.context, postReport, { ...a, startedAtMs: a.startedAtMs + 1 }, reader.token), { code: 'CONFLICT' })
  await assert.rejects(service.submitReport(reader.context, postReport, { requestId: 'expired', startedAtMs: initialTime - 6 * dayMs }, reader.token), { code: 'REQUEST_EXPIRED' })
  await assert.rejects(service.submitReport(reader.context, postReport, { requestId: 'future', startedAtMs: initialTime + dayMs + 5 * 60_000 + 1 }, reader.token), { code: 'REQUEST_EXPIRED' })
  assert.equal(snapshot().reports.size, 1)
})

test('版本冲突保留案件，并发下架及重放共享唯一结论、审计、内容变更和清理意图', async () => {
  const { service, community, author, reader, other, maintainer, secondMaintainer, seedPost, mutation, snapshot, advance, now } = await fixture()
  seedPost('post', { revision: 3 })
  await community.createReply({ postId: 'post', body: '可见回复' }, reader.actor, mutation('reply'))
  const [first, second] = await Promise.all([reader, other].map(user => service.submitReport(user.context, postReport, mutation('report'), user.token)))
  assert.notEqual(first.reportId, second.reportId)
  assert.equal(snapshot().cases.size, 1)
  const stale = { reportId: first.reportId, expectedTargetRevision: 2 }
  await assert.rejects(service.takeDown(maintainer.context, stale, mutation('stale'), maintainer.token), { code: 'CONFLICT' })
  assert.equal(snapshot().posts.get('post')?.replyCount, 1)

  const a = { ...stale, expectedTargetRevision: 3 }
  const b = { reportId: second.reportId, expectedTargetRevision: 3 }
  const actionA = mutation('take-down-A')
  const actionB = mutation('take-down-B')
  advance(1)
  const [removedA, removedB] = await Promise.all([
    service.takeDown(maintainer.context, a, actionA, maintainer.token),
    service.takeDown(secondMaintainer.context, b, actionB, secondMaintainer.token),
  ])
  const result = { state: 'processed', outcome: 'takenDown', processedAtMs: now() }
  assert.deepEqual(removedA, { reportId: a.reportId, ...result })
  assert.deepEqual(removedB, { reportId: b.reportId, ...result })
  const rows = snapshot()
  assert.deepEqual(rows.posts.get('post'), { ...rows.posts.get('post'), state: 'takenDown', replyCount: 0, revision: 4 })
  assert.equal(rows.actions.size, 1)
  assert.equal(rows.moderationReceipts.size, 4)
  assert.equal(rows.removalEffects.size, 1)
  const [audit] = rows.actions.values()
  assert.equal(audit.actorId, audit.requestId === actionA.requestId ? maintainer.actor.userId : secondMaintainer.actor.userId)
  assert.deepEqual({ ...audit, actorId: '', actionId: '', requestId: '' }, {
    ...postTarget,
    actorId: '',
    actionId: '',
    requestId: '',
    action: 'takeDown',
    outcome: 'takenDown',
    targetRevision: 3,
    processedAtMs: now(),
    purgeAtMs: now() + 30 * dayMs,
  })
  assert.deepEqual(rows.removalEffects.get(moderationCaseId(postTarget)), { ...postTarget, targetRevision: 3, processedAtMs: now(), purgeAtMs: now() + 30 * dayMs })
  assert.deepEqual((await community.list({})).items, [])
  await assert.rejects(community.post({ postId: 'post' }, author.actor), { code: 'NOT_FOUND' })
  await assert.rejects(community.createReply({ postId: 'post', body: '不可写' }, reader.actor, mutation('late-reply')), { code: 'NOT_FOUND' })
  assert.deepEqual((await service.reports(maintainer.context, { state: 'processed' }, maintainer.token)).items.map(item => item.outcome), ['takenDown', 'takenDown'])
  assert.equal((await service.report(maintainer.context, { reportId: second.reportId }, maintainer.token)).targetRevision, 3)
  assert.deepEqual(await service.takeDown(maintainer.context, a, actionA, maintainer.token), removedA)
  await assert.rejects(service.takeDown(maintainer.context, b, actionA, maintainer.token), { code: 'CONFLICT' })
  assert.deepEqual(await service.submitReport(reader.context, postReport, mutation('again'), reader.token), { result: 'duplicate', reportId: first.reportId })
  await assert.rejects(service.submitReport(secondMaintainer.context, postReport, mutation('first'), secondMaintainer.token), { code: 'NOT_FOUND' })
})

test('回复下架只减少一次公开计数，写清理、审计或回执失败均回滚', async () => {
  const { service, community, author, reader, other, maintainer, seedPost, mutation, snapshot, failNext } = await fixture()
  seedPost('post')
  const { reply } = await community.createReply({ postId: 'post', body: '被举报回复' }, other.actor, mutation('reply'))
  await community.createReply({ postId: 'post', body: '仍公开回复' }, reader.actor, mutation('remaining-reply'))
  const input = { targetType: 'reply', targetId: reply.replyId, reason: 'other' }
  await assert.rejects(service.submitReport(other.context, input, mutation('self'), other.token), { code: 'FORBIDDEN' })
  const reportMutation = mutation('report')
  const beforeReport = snapshot()
  failNext('putModerationReceipt')
  await assert.rejects(service.submitReport(reader.context, input, reportMutation, reader.token), { code: 'UNAVAILABLE', message: 'UNAVAILABLE', retryable: true })
  assert.deepEqual(snapshot(), beforeReport)
  const { reportId } = await service.submitReport(reader.context, input, reportMutation, reader.token)
  const actionInput = { reportId, expectedTargetRevision: 1 }
  const actionMutation = mutation('take-down')
  const beforeAction = snapshot()
  for (const fault of ['stageTakeDownEffects', 'putAction', 'putModerationReceipt'] as const) {
    failNext(fault)
    await assert.rejects(service.takeDown(maintainer.context, actionInput, actionMutation, maintainer.token), { code: 'UNAVAILABLE', message: 'UNAVAILABLE', retryable: true })
    assert.deepEqual(snapshot(), beforeAction)
  }
  const result = await service.takeDown(maintainer.context, actionInput, actionMutation, maintainer.token)
  assert.equal(result.outcome, 'takenDown')
  assert.equal((await community.post({ postId: 'post' }, author.actor)).replyCount, 1)
  assert.deepEqual((await community.replies({ postId: 'post' })).items.map(item => item.body), ['仍公开回复'])
  assert.deepEqual(await service.takeDown(maintainer.context, actionInput, mutation('new-take-down'), maintainer.token), result)
  await community.deleteReply({ replyId: reply.replyId }, other.actor, mutation('delete-reply'))
  assert.equal((await community.post({ postId: 'post' })).replyCount, 1)
  assert.equal((await service.report(maintainer.context, { reportId }, maintainer.token)).outcome, 'takenDown')
  assert.equal(snapshot().actions.size, 1)
})

test('下架父帖只关闭父帖案件，维护者仍可审阅单独举报的原回复', async () => {
  const { service, community, author, reader, other, maintainer, seedPost, mutation, snapshot } = await fixture()
  seedPost('post')
  const { reply } = await community.createReply({ postId: 'post', body: '原回复正文' }, author.actor, mutation('reply'))
  const input = { targetType: 'reply', targetId: reply.replyId, reason: 'personalInfo' }
  const { reportId: replyReportId } = await service.submitReport(reader.context, input, mutation('reply-report'), reader.token)
  const { reportId: postReportId } = await service.submitReport(reader.context, postReport, mutation('post-report'), reader.token)
  await service.takeDown(maintainer.context, { reportId: postReportId, expectedTargetRevision: 1 }, mutation('hide-post'), maintainer.token)
  await assert.rejects(community.replies({ postId: 'post' }), { code: 'NOT_FOUND' })
  await assert.rejects(community.replies({ postId: 'post' }, author.actor), { code: 'NOT_FOUND' })
  await assert.rejects(service.submitReport(other.context, input, mutation('report-hidden-reply'), other.token), { code: 'NOT_FOUND' })
  await assert.rejects(service.report(reader.context, { reportId: replyReportId }, reader.token), { code: 'FORBIDDEN' })
  assert.deepEqual(await service.report(maintainer.context, { reportId: replyReportId }, maintainer.token), {
    reportId: replyReportId,
    targetType: 'reply',
    preview: '原回复正文',
    reason: 'personalInfo',
    reportedAtMs: initialTime,
    state: 'pending',
    body: '原回复正文',
    targetRevision: 1,
    imageIds: [],
  })
  assert.equal((await service.takeDown(maintainer.context, { reportId: replyReportId, expectedTargetRevision: 1 }, mutation('hide-reply'), maintainer.token)).outcome, 'takenDown')
  assert.equal(snapshot().posts.get('post')?.replyCount, 0)
  assert.equal(snapshot().replies.get(reply.replyId)?.state, 'takenDown')
})

test('维护列表和详情只输出投影，图片 ID 受案件授权端口和当前证据引用约束', async () => {
  const imageReads: Parameters<NonNullable<ModerationDependencies['readEvidenceImageIds']>>[] = []
  const { service, reader, maintainer, seedPost, mutation, snapshot } = await fixture(async (...args) => {
    imageReads.push(args)
    return ['asset-2', 'asset-1', 'raw/cos-private-key', 'another-post']
  })
  const post = { imageIds: ['asset-1', 'asset-2', 'asset-blocked', 'asset-2', { objectKey: 'raw/cos-private-key' }], attachment: { ownerId: 'private' } }
  seedPost('post', post)
  const { reportId } = await service.submitReport(reader.context, postReport, mutation('report'), reader.token)
  const item = { reportId, targetType: 'post', preview: '网络体验', reason: 'spam', reportedAtMs: initialTime, state: 'pending' }
  assert.deepEqual((await service.reports(maintainer.context, {}, maintainer.token)).items, [item])
  await assert.rejects(service.report(reader.context, { reportId }, reader.token), { code: 'FORBIDDEN' })
  assert.deepEqual(imageReads, [])
  assert.deepEqual(await service.report(maintainer.context, { reportId }, maintainer.token), {
    ...item,
    postId: 'post',
    category: 'networkExperience',
    title: '网络体验',
    body: '帖子正文',
    targetRevision: 1,
    imageIds: ['asset-1', 'asset-2'],
  })
  assert.deepEqual(imageReads, [[maintainer.context, { reportId, postId: 'post', targetRevision: 1, imageIds: ['asset-1', 'asset-2', 'asset-blocked', 'asset-2'] }]])
  assert.equal(snapshot().reports.get(reportId)?.reporterId, reader.actor.userId)

  await assert.rejects(service.submitReport(reader.context, { ...postReport, extraPrivateKey: 'secret' }, mutation('bad'), reader.token), { code: 'BAD_REQUEST', issues: [{ field: 'input', reason: 'unknown' }] })
  await assert.rejects(service.submitReport(reader.context, { ...postReport, reason: 'bad' }, mutation('bad'), reader.token), { code: 'BAD_REQUEST', issues: [{ field: 'reason', reason: 'invalid' }] })
  await assert.rejects(service.submitReport(reader.context, { ...postReport, targetType: 'user' }, mutation('bad'), reader.token), { code: 'BAD_REQUEST', issues: [{ field: 'targetType', reason: 'invalid' }] })
  await assert.rejects(service.takeDown(maintainer.context, { reportId, expectedTargetRevision: Number.NaN }, mutation('bad'), maintainer.token), { code: 'BAD_REQUEST' })
  await assert.rejects(service.takeDown(maintainer.context, { reportId, expectedTargetRevision: 1 }, undefined, maintainer.token), { code: 'BAD_REQUEST' })
})
