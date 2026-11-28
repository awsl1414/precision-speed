import type { RankListData } from '../../server/modules/ranking/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 排行契约沿用 Node 内置运行器，便于适配器复跑测试。
import { test as it } from 'node:test'
import { createRankingService, rankingWindowMs } from '../../server/modules/ranking/index.ts'
import { alice, bob, code, data, fixture, guest, report, scope, startMs } from './fixture.ts'

function cursorOf(page: RankListData): string {
  assert.ok(page.nextCursor)
  return page.nextCursor
}

it('分页使用三字段降序，保留首屏锚点并按实时状态剔除缓存', async () => {
  const f = fixture()
  const tiedRecords = []
  for (const id of [1, 2, 3, 4]) {
    const score = report(id)
    const published = data(await f.publish(score))
    assert.ok(published.recordId)
    tiedRecords.push({ id: published.recordId, score })
  }
  const orderedTies = tiedRecords.map(entry => entry.id).sort().reverse()
  const oldest = data(await f.publish(report(5, { finishedAtMs: startMs - 200 })))
  f.setTime(startMs + 1)
  const newerPublication = data(await f.publish(report(6)))
  const newerFinish = data(await f.publish(report(7, { finishedAtMs: startMs - 10 })))
  assert.ok(newerFinish.recordId && newerPublication.recordId)
  const first = data(await f.service.list(alice, { limit: 3 }, 'alice'))
  assert.equal(first.asOfMs, startMs + 1)
  assert.deepEqual(first.items.map(item => item.recordId), [newerFinish.recordId, newerPublication.recordId, orderedTies[0]])

  f.setTime(startMs + 2)
  const newOldFinish = data(await f.publish(report(8, { finishedAtMs: startMs - 500 })))
  data(await f.withdraw(newerFinish.recordId))
  const replaced = tiedRecords.find(record => record.id === orderedTies[1])
  assert.ok(replaced)
  data(await f.withdraw(replaced.id))
  data(await f.publish(replaced.score, 2))
  const unknownId = '0'.repeat(64)
  const second = data(await f.service.list(alice, {
    cursor: cursorOf(first),
    limit: 2,
    checkRecordIds: [newerFinish.recordId, newerPublication.recordId, replaced.id, unknownId, unknownId],
  }, 'alice'))
  assert.equal(second.asOfMs, startMs + 2)
  assert.deepEqual(second.unavailableRecordIds, [newerFinish.recordId, replaced.id, unknownId])
  assert.deepEqual(second.items.map(item => item.recordId), orderedTies.slice(2))
  const third = data(await f.service.list(alice, { cursor: cursorOf(second), limit: 2 }, 'alice'))
  assert.deepEqual(third.items.map(item => item.recordId), [oldest.recordId])
  assert.equal(third.nextCursor, null)
  const refresh = data(await f.service.list(alice, {}, 'alice'))
  assert.ok(refresh.items.some(item => item.recordId === newOldFinish.recordId))
  assert.ok(refresh.items.some(item => item.recordId === replaced.id))
})

it('签名游标与应用、环境、查看人和原始 30 分钟绑定', async () => {
  const f = fixture()
  for (let i = 1; i <= 3; i += 1) {
    data(await f.publish(report(i)))
  }
  const privateCursor = cursorOf(data(await f.service.list(alice, { limit: 1 }, 'alice')))
  const guestCursor = cursorOf(data(await f.service.list(guest, { limit: 1 })))
  const [payload] = privateCursor.split('.')
  assert.ok(!Buffer.from(payload, 'base64url').toString('utf8').includes('alice-private-user-id'))
  for (const value of [`${privateCursor}\n`, `!${privateCursor}`, `${privateCursor.slice(0, -1)}${privateCursor.endsWith('a') ? 'b' : 'a'}`, null]) {
    assert.equal(code(await f.service.list(alice, { cursor: value }, 'alice')), 'CURSOR_INVALID')
  }
  assert.equal(code(await f.service.list(bob, { cursor: privateCursor }, 'bob')), 'CURSOR_INVALID')
  assert.equal(code(await f.service.list(alice, { cursor: privateCursor }, 'expired')), 'CURSOR_INVALID')
  assert.ok((await f.service.list(alice, { cursor: guestCursor }, 'expired')).ok)
  assert.equal(code(await f.service.list(alice, { cursor: guestCursor }, 'alice')), 'CURSOR_INVALID')
  const nextEnv = { ...scope, environmentId: 'other-fixture-env' }
  const elsewhere = createRankingService({ ...f.options, scope: nextEnv })
  assert.equal(code(await elsewhere.list({ ...guest, ...nextEnv }, { cursor: guestCursor })), 'CURSOR_INVALID')
  f.setTime(startMs + 30 * 60 * 1000 - 1)
  const secondCursor = cursorOf(data(await f.service.list(alice, { cursor: privateCursor, limit: 1 }, 'alice')))
  f.setTime(startMs + 30 * 60 * 1000)
  assert.equal(code(await f.service.list(alice, { cursor: privateCursor }, 'alice')), 'CURSOR_INVALID')
  assert.equal(code(await f.service.list(alice, { cursor: secondCursor }, 'alice')), 'CURSOR_INVALID')
})

it('扫描上限内的空页推进到最后扫描项，到期缓存随查询剔除', async () => {
  const scanLimits: number[] = []
  const f = fixture({ wrapStore: store => ({
    ...store,
    async scanRankCandidates(query) {
      scanLimits.push(query.limit)
      return store.scanRankCandidates(query)
    },
  }) })
  const first = data(await f.publish(report(1)))
  const expiredIds: string[] = []
  for (let i = 2; i <= 7; i += 1) {
    const published = data(await f.publish(report(i, { finishedAtMs: startMs - rankingWindowMs + 1 })))
    assert.ok(published.recordId)
    expiredIds.push(published.recordId)
  }
  const page = data(await f.service.list(guest, { limit: 1 }))
  assert.deepEqual(page.items.map(item => item.recordId), [first.recordId])
  f.setTime(startMs + 1)
  const afterExpiry = data(await f.service.list(guest, { cursor: cursorOf(page), limit: 1, checkRecordIds: expiredIds }))
  assert.deepEqual(afterExpiry.items, [])
  assert.deepEqual(afterExpiry.unavailableRecordIds, expiredIds)
  const end = data(await f.service.list(guest, { cursor: cursorOf(afterExpiry), limit: 1 }))
  assert.deepEqual(end.items, [])
  assert.equal(end.nextCursor, null)
  assert.deepEqual(scanLimits, [5, 5, 5])
  for (const invalid of [{ limit: 0 }, { limit: 51 }, { limit: '1' }, { checkRecordIds: Array.from({ length: 101 }).fill(expiredIds[0]) }, { checkRecordIds: [`${expiredIds[0]}\n`] }, { nodeId: 'node-a' }]) {
    assert.equal(code(await f.service.list(guest, invalid)), 'BAD_REQUEST')
  }
})

it('分页扫描期间撤回的候选在查询当前记录时被剔除', async () => {
  let afterScan: (() => Promise<void>) | undefined
  const f = fixture({ wrapStore: store => ({
    ...store,
    async scanRankCandidates(query) {
      const page = await store.scanRankCandidates(query)
      await afterScan?.()
      return page
    },
  }) })
  const newest = data(await f.publish(report(1, { finishedAtMs: startMs })))
  const older = data(await f.publish(report(2)))
  assert.ok(newest.recordId)
  const recordId = newest.recordId
  afterScan = async () => {
    data(await f.withdraw(recordId))
  }
  const page = data(await f.service.list(guest, { limit: 1, checkRecordIds: [recordId] }))
  assert.deepEqual(page.items.map(item => item.recordId), [older.recordId])
  assert.deepEqual(page.unavailableRecordIds, [recordId])
  assert.equal(page.nextCursor, null)
})
