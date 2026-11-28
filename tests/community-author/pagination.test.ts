import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 服务端契约用例由 Node 原生测试运行器统一执行。
import { test } from 'node:test'
import { createCloudbaseCommunityAuthorService, createCloudbaseCommunityAuthorStore } from '../../server/adapters/cloudbase/business/community-author-store.ts'
import { accountB, authorFixture, cursorSigningKey, scope } from './fixture.ts'

test('按提交时间和 ID 严格倒序，分页固定首屏时点并重核状态', async () => {
  const fixture = authorFixture()
  const { actor } = await fixture.login()
  const { actor: other } = await fixture.login(accountB)
  const { authorReads, now, seed, advance } = fixture
  const asOfMs = now()
  seed('c', actor.userId, { submittedAtMs: asOfMs })
  seed('b', actor.userId, { submittedAtMs: asOfMs, state: 'published', publishedAtMs: asOfMs })
  seed('a', actor.userId, { submittedAtMs: asOfMs, state: 'published', publishedAtMs: asOfMs })
  seed('z', actor.userId, { submittedAtMs: asOfMs - 5, state: 'published', publishedAtMs: asOfMs + 10 })
  seed('other', other.userId, { submittedAtMs: asOfMs })

  const first = await authorReads.mine({ limit: 1 }, actor)
  assert.equal(first.asOfMs, asOfMs)
  assert.deepEqual(first.items.map(item => item.postId), ['c'])
  assert.ok(first.nextCursor)
  const payload = JSON.parse(Buffer.from(first.nextCursor.split('.')[0], 'base64url').toString('utf8'))
  assert.equal(payload.op, 'community.mine')
  assert.equal(payload.expiresAtMs, asOfMs + 30 * 60 * 1_000)
  assert.equal(JSON.stringify(payload).includes(actor.userId), false)

  advance(10)
  seed('new', actor.userId, { submittedAtMs: now() })
  fixture.hooks.projected = (collection) => {
    assert.equal(collection, 'posts')
    seed('b', actor.userId, { submittedAtMs: asOfMs, state: 'deleted' })
    seed('a', actor.userId, { submittedAtMs: now(), revision: 2 })
  }
  const next = await authorReads.mine({ limit: 2, cursor: first.nextCursor }, actor)
  assert.equal(next.asOfMs, asOfMs)
  assert.equal(next.nextCursor, null)
  assert.deepEqual(next.items.map(item => item.postId), ['z'])
  delete fixture.hooks.projected
  assert.deepEqual((await authorReads.mine({}, actor)).items.map(item => item.postId), ['new', 'a', 'c', 'z'])

  const otherEnvironment = createCloudbaseCommunityAuthorService({
    getDatabase: () => fixture.database,
    now,
    cursorSigningKey,
    scope: { ...scope, environmentId: 'different-env' },
  })
  const queries = fixture.queries.length
  await assert.rejects(otherEnvironment.mine({ cursor: first.nextCursor }, actor), { code: 'CURSOR_INVALID' })
  await assert.rejects(authorReads.mine({ cursor: first.nextCursor }, other), { code: 'CURSOR_INVALID' })
  await assert.rejects(authorReads.mine({ cursor: `${first.nextCursor}\n` }, actor), { code: 'CURSOR_INVALID' })
  await assert.rejects(authorReads.mine({ cursor: `${first.nextCursor.slice(0, -1)}!` }, actor), { code: 'CURSOR_INVALID' })
  for (const limit of [0, 51, 2.5, '2']) {
    await assert.rejects(authorReads.mine({ limit }, actor), { code: 'BAD_REQUEST' })
  }
  advance(30 * 60 * 1_000 - 10)
  await assert.rejects(authorReads.mine({ cursor: first.nextCursor }, actor), { code: 'CURSOR_INVALID' })
  assert.equal(fixture.queries.length, queries)
})

test('扫描额度耗尽仍按最后扫描项续页，CloudBase 分段读取同一索引顺序', async () => {
  const fixture = authorFixture()
  const { actor } = await fixture.login()
  const { seed, authorReads, database, now, queries, operations } = fixture
  const ownerId = actor.userId
  for (let i = 0; i < 260; i++) {
    seed(`post-${String(i).padStart(3, '0')}`, ownerId, { submittedAtMs: now(), state: i >= 255 ? 'deleted' : 'pending' })
  }
  const first = await authorReads.mine({ limit: 1 }, actor)
  assert.deepEqual(first.items, [])
  assert.ok(first.nextCursor)
  assert.deepEqual(operations.filter(entry => entry.collection === 'posts').map(entry => entry.id), [
    'post-259',
    'post-258',
    'post-257',
    'post-256',
    'post-255',
  ])
  assert.deepEqual((await authorReads.mine({ limit: 1, cursor: first.nextCursor }, actor)).items.map(item => item.postId), ['post-254'])

  const store = createCloudbaseCommunityAuthorStore(() => database)
  queries.length = 0
  const page = await store.scanOwnedPosts({ ownerId, asOfMs: now(), after: null, limit: 250 })
  assert.equal(page.hasMore, true)
  assert.equal(page.tuples.length, 250)
  assert.deepEqual(page.tuples[0], [now(), 'post-259'])
  assert.deepEqual(page.tuples[249], [now(), 'post-010'])
  assert.deepEqual(queries.map(query => query.limit), [100, 100, 51])
  for (const query of queries) {
    assert.equal(query.collection, 'posts')
    assert.deepEqual(query.order, [['submittedAtMs', 'desc'], ['_id', 'desc']])
    assert.deepEqual(query.projection, { _id: true, submittedAtMs: true })
  }
})
