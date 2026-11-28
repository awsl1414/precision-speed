import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 与社区服务共用 Node 原生测试运行器。
import { test } from 'node:test'
import { dayMs, fixture, initialTime } from './fixture.ts'

const postReport = { targetType: 'post', targetId: 'post', reason: 'other' }

test('作者删除与案件结论同事务，两条举报继承 targetRemoved，维护确认保持原处理时间', async () => {
  const { service, community, author, reader, other, maintainer, seedPost, mutation, advance, now, snapshot, failNext } = await fixture()
  seedPost('post', { revision: 2 })
  const [first, second] = await Promise.all([reader, other].map(user => service.submitReport(user.context, postReport, mutation('report'), user.token)))
  const deleteInput = { postId: 'post', expectedRevision: 2 }
  const request = mutation('delete-post')
  const before = snapshot()
  failNext('putReceipt')
  await assert.rejects(community.deletePost(deleteInput, author.actor, request), { code: 'UNAVAILABLE' })
  assert.deepEqual(snapshot(), before)

  advance(1_000)
  assert.deepEqual(await community.deletePost(deleteInput, author.actor, request), { removed: true })
  const processedAtMs = now()
  assert.equal(snapshot().posts.get('post')?.state, 'deleted')
  assert.equal(snapshot().posts.get('post')?.revision, 3)
  assert.equal(snapshot().actions.size, 0)
  assert.deepEqual((await service.reports(maintainer.context, { state: 'pending' }, maintainer.token)).items, [])
  assert.deepEqual((await service.reports(maintainer.context, { state: 'processed' }, maintainer.token)).items.map(item => item.outcome), ['targetRemoved', 'targetRemoved'])
  assert.equal((await service.report(maintainer.context, { reportId: first.reportId }, maintainer.token)).targetRevision, 2)
  advance(1_000)
  assert.deepEqual(await service.takeDown(maintainer.context, { reportId: second.reportId, expectedTargetRevision: 2 }, mutation('after-delete'), maintainer.token), {
    reportId: second.reportId,
    state: 'processed',
    outcome: 'targetRemoved',
    processedAtMs,
  })
  assert.equal(snapshot().actions.size, 0)
})

test('竞争下架和作者删除时，案件保存首先提交的处理结论', async () => {
  const { service, community, author, reader, maintainer, seedPost, mutation, snapshot, conflicts } = await fixture()
  seedPost('post')
  const { reportId } = await service.submitReport(reader.context, postReport, mutation('report'), reader.token)
  const [deletion, action] = await Promise.allSettled([
    community.deletePost({ postId: 'post', expectedRevision: 1 }, author.actor, mutation('delete')),
    service.takeDown(maintainer.context, { reportId, expectedTargetRevision: 1 }, mutation('take-down'), maintainer.token),
  ])
  assert.equal(action.status, 'fulfilled')
  assert.ok(conflicts() > 0)
  const rows = snapshot()
  if (deletion.status === 'fulfilled') {
    assert.equal(action.value.outcome, 'targetRemoved')
    assert.equal(rows.posts.get('post')?.state, 'deleted')
    assert.equal(rows.actions.size, 0)
  }
  else {
    assert.equal(deletion.reason.code, 'CONFLICT')
    assert.equal(action.value.outcome, 'takenDown')
    assert.equal(rows.posts.get('post')?.state, 'takenDown')
    assert.equal(rows.actions.size, 1)
    await community.deletePost({ postId: 'post', expectedRevision: 2 }, author.actor, mutation('after-take-down'))
    assert.equal((await service.report(maintainer.context, { reportId }, maintainer.token)).outcome, 'takenDown')
  }
})

test('举报翻页固定首屏时点并按时间和主键倒序，校验角色、筛选、签名和 30 分钟期限', async () => {
  const { service, reader, maintainer, secondMaintainer, seedPost, mutation, advance, scanLimits } = await fixture()
  const reports = []
  for (const targetId of ['a', 'b', 'c']) {
    seedPost(targetId)
    reports.push(await service.submitReport(reader.context, { ...postReport, targetId }, mutation(targetId), reader.token))
  }
  const sortedIds = reports.map(item => item.reportId).sort().reverse()
  const query = { state: 'pending', limit: 1 }
  const first = await service.reports(maintainer.context, query, maintainer.token)
  assert.equal(first.items[0].reportId, sortedIds[0])
  assert.equal(first.asOfMs, initialTime)
  assert.ok(first.nextCursor)
  const [payload, signature] = first.nextCursor.split('.')
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  assert.equal(decoded.op, 'moderation.reports')
  assert.deepEqual(decoded.filters, { state: 'pending' })
  assert.equal(decoded.expiresAtMs, initialTime + 30 * 60_000)
  assert.deepEqual(decoded.lastScannedSortTuple, [initialTime, first.items[0].reportId])
  assert.ok(!JSON.stringify(decoded).includes(maintainer.actor.userId))
  assert.deepEqual(scanLimits, [5])
  await assert.rejects(service.reports(secondMaintainer.context, { ...query, cursor: first.nextCursor }, secondMaintainer.token), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.reports(maintainer.context, { state: 'processed', cursor: first.nextCursor }, maintainer.token), { code: 'CURSOR_INVALID' })
  const forged = Buffer.from(JSON.stringify({ ...decoded, lastScannedSortTuple: [initialTime, sortedIds[1]] })).toString('base64url')
  await assert.rejects(service.reports(maintainer.context, { ...query, cursor: `${forged}.${signature}` }, maintainer.token), { code: 'CURSOR_INVALID' })
  await assert.rejects(service.reports(maintainer.context, { state: 'unknown' }, maintainer.token), { code: 'BAD_REQUEST' })
  await assert.rejects(service.reports(maintainer.context, { limit: 51 }, maintainer.token), { code: 'BAD_REQUEST' })
  advance(1)
  seedPost('latest')
  await service.submitReport(reader.context, { ...postReport, targetId: 'latest' }, mutation('latest'), reader.token)
  await service.takeDown(maintainer.context, { reportId: sortedIds[1], expectedTargetRevision: 1 }, mutation('take-down'), maintainer.token)
  const next = await service.reports(maintainer.context, { ...query, cursor: first.nextCursor }, maintainer.token)
  assert.deepEqual(next.items.map(item => item.reportId), [sortedIds[2]])
  assert.equal(next.nextCursor, null)
  assert.equal(next.asOfMs, initialTime)
  advance(30 * 60_000 - 1)
  await assert.rejects(service.reports(maintainer.context, { ...query, cursor: first.nextCursor }, maintainer.token), { code: 'CURSOR_INVALID' })
})

test('待处理分页前推到最后扫描项，到期案件在物理清理前即不可读', async () => {
  const { service, reader, maintainer, session, seedPost, mutation, advance, scanLimits, snapshot } = await fixture()
  seedPost('post')
  const pending = await service.submitReport(reader.context, postReport, mutation('first-report'), reader.token)
  for (let i = 0; i < 5; i += 1) {
    advance(1)
    const targetId = `processed-${i}`
    seedPost(targetId)
    const { reportId } = await service.submitReport(reader.context, { ...postReport, targetId }, mutation(`report-${i}`), reader.token)
    await service.takeDown(maintainer.context, { reportId, expectedTargetRevision: 1 }, mutation(`take-down-${i}`), maintainer.token)
  }
  const query = { state: 'pending', limit: 1 }
  const first = await service.reports(maintainer.context, query, maintainer.token)
  assert.deepEqual(first.items, [])
  assert.ok(first.nextCursor)
  assert.equal((await service.reports(maintainer.context, { ...query, cursor: first.nextCursor }, maintainer.token)).items[0].reportId, pending.reportId)
  assert.deepEqual(scanLimits, [5, 5])

  advance(30 * dayMs)
  const renewed = await session('maintainer', true)
  assert.equal(snapshot().reports.size, 6)
  assert.deepEqual((await service.reports(renewed.context, { state: 'processed' }, renewed.token)).items, [])
  const expired = [...snapshot().reports.values()].find(r => r.targetId === 'processed-4')!
  await assert.rejects(service.report(renewed.context, { reportId: expired.reportId }, renewed.token), { code: 'NOT_FOUND' })
  assert.equal((await service.report(renewed.context, { reportId: pending.reportId }, renewed.token)).state, 'pending')
})

test('同页举报共用一次案件读取，其间提交的处理结果在下一次读取立即生效', async () => {
  const { service, store, reader, other, maintainer, seedPost, mutation } = await fixture()
  seedPost('post')
  const [first] = await Promise.all([reader, other].map(user => service.submitReport(user.context, postReport, mutation('report'), user.token)))
  const getCase = store.getCase
  let reads = 0
  store.getCase = async (target) => {
    const record = await getCase(target)
    reads += 1
    if (reads === 1) {
      await service.takeDown(maintainer.context, { reportId: first.reportId, expectedTargetRevision: 1 }, mutation('concurrent'), maintainer.token)
    }
    return record
  }
  const states = async () => (await service.reports(maintainer.context, {}, maintainer.token)).items.map(item => item.state)
  assert.deepEqual(await states(), ['pending', 'pending'])
  assert.equal(reads, 1)
  assert.deepEqual(await states(), ['processed', 'processed'])
  assert.equal(reads, 2)
})
