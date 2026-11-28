import type { TopicLink } from '../../server/modules/community-topics/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 与社区 V1 套件共用 Node 原生运行器。
import { test } from 'node:test'
import { topicIdFor, topicLinkIdFor } from '../../server/modules/community-topics/index.ts'
import { author, fixture, post, startMs } from './fixture.ts'

test('搜索按同名、前缀、包含及组内规范化名称排序，并按需探测', async () => {
  const db = fixture()
  const names = ['z WiFi', 'WiFi测速', 'a WiFi', 'WiFi', 'WiFi-5', '非相关话题']
  for (const [index, name] of names.entries()) {
    const value = post(`post-${index}`)
    await db.publish(value, await db.approve(value, [{ name }]))
  }
  const exactTopicId = topicIdFor('wifi')
  assert.deepEqual(await db.service.topicSearch({ query: ' # WIFI\u0085', limit: 1 }), {
    items: [{ topicId: exactTopicId, name: 'WiFi', publicPostCount: 1 }],
    exactTopicId,
  })
  assert.deepEqual(db.probes, [])
  const search = await db.service.topicSearch({ query: 'WiFi', limit: 4 })
  assert.equal(search.exactTopicId, exactTopicId)
  assert.deepEqual(search.items.map(item => item.name), ['WiFi', 'WiFi-5', 'WiFi测速', 'a WiFi'])
  assert.deepEqual(db.probes, [
    { match: 'prefix', normalizedQuery: 'wifi', limit: 15, maxExamined: 400 },
    { match: 'contains', normalizedQuery: 'wifi', limit: 5, maxExamined: 400 },
  ])
  assert.deepEqual(await db.service.topicSearch({ query: '测' }), {
    items: [{ topicId: topicIdFor('wifi测速'), name: 'WiFi测速', publicPostCount: 1 }],
  })
  assert.deepEqual((await db.service.topicSearch({ query: '-' })).items.map(item => item.name), ['WiFi-5'])
  await assert.rejects(db.service.topicSearch({ query: '.*' }), { code: 'BAD_REQUEST' })
  await assert.rejects(db.service.topicSearch({ limit: 21 }), { code: 'BAD_REQUEST' })
})

test('空搜索按仍公开的最近发帖去重排序，不采用已移除帖子的时间', async () => {
  const db = fixture()
  const deleted = post('newest')
  const fiber = post('fiber', startMs - 1)
  const anotherFiber = post('fiber-2', startMs - 2)
  const mobile = post('mobile', startMs - 3)
  await db.publish(deleted, await db.approve(deleted, [{ name: '移动体验' }]))
  await db.publish(fiber, await db.approve(fiber, [{ name: '光纤网络' }]))
  await db.publish(anotherFiber, await db.approve(anotherFiber, [{ name: '光纤网络' }]))
  await db.publish(mobile, await db.approve(mobile, [{ name: '移动体验' }]))
  const stale = [...db.snapshot().links.values()].find(link => link.postId === deleted.postId)
  assert.ok(stale)
  await db.remove(deleted.postId, 'deleted')
  db.snapshot().links.set(topicLinkIdFor(stale.topicId, stale.postId), stale)
  assert.deepEqual(await db.service.topicSearch({ query: '\u3000#\t' }), {
    items: [
      { topicId: topicIdFor('光纤网络'), name: '光纤网络', publicPostCount: 2 },
      { topicId: topicIdFor('移动体验'), name: '移动体验', publicPostCount: 1 },
    ],
  })
})

test('包含搜索和近期聚合耗尽探测预算时返回可重试错误', async () => {
  let recentQueries = 0
  let scanned = 0
  const db = fixture({
    wrapStore(store) {
      return {
        ...store,
        async scanRecentTopicLinks(query) {
          recentQueries += 1
          const page = await store.scanRecentTopicLinks(query)
          scanned += page.links.length
          return page
        },
      }
    },
  })
  const topicId = topicIdFor('有效话题')
  for (let index = 0; index < 401; index += 1) {
    const name = `无匹配-${index}`
    const id = topicIdFor(name)
    db.snapshot().topics.set(id, { topicId: id, name, normalizedName: name, discoverable: true, publicPostCount: 1 })
    const postId = `missing-${index}`
    db.snapshot().links.set(topicLinkIdFor(topicId, postId), { topicId, postId, publishedAtMs: startMs - index })
  }
  await assert.rejects(db.service.topicSearch({ query: '目标' }), { code: 'UNAVAILABLE', retryable: true })
  await assert.rejects(db.service.topicSearch({}), { code: 'UNAVAILABLE', retryable: true })
  assert.equal(recentQueries, 10)
  assert.equal(scanned, 400)
})

test('话题按公开时间和主键跨分类翻页，游标绑定话题、读者、锚点和有效期', async () => {
  const db = fixture()
  const topicId = topicIdFor('跨区测速')
  const unrelated = topicIdFor('其他话题')
  const rows = [
    post('d', startMs - 1, 'broadbandPlan'),
    post('a', startMs, 'networkExperience'),
    post('b', startMs, 'broadbandPlan'),
    post('c', startMs, 'networkExperience'),
  ]
  for (const value of rows) {
    await db.publish(value, await db.approve(value, [{ name: '跨区测速' }]))
  }
  const initial = await db.service.topicPosts({ topicId, limit: 1 }, author)
  assert.equal(initial.asOfMs, startMs)
  assert.equal(initial.items[0]?.postId, 'c')
  assert.equal(initial.items[0]?.mine, true)
  assert.equal(initial.items[0]?.moreTopics, false)
  assert.ok(initial.nextCursor)
  const cursor = initial.nextCursor
  const body = Buffer.from(cursor.split('.')[0], 'base64url').toString('utf8')
  assert.ok(!body.includes(author.userId))
  await assert.rejects(db.service.topicPosts({ topicId: unrelated, cursor }, author), { code: 'CURSOR_INVALID' })
  await assert.rejects(db.service.topicPosts({ topicId, cursor }), { code: 'CURSOR_INVALID' })
  await assert.rejects(db.service.topicPosts({ topicId, cursor }, { ...author, userId: 'other' }), { code: 'CURSOR_INVALID' })
  await assert.rejects(db.service.topicPosts({ topicId, cursor: `a${cursor.slice(1)}` }, author), { code: 'CURSOR_INVALID' })
  await assert.rejects(db.service.topicPosts({ topicId, cursor: `${cursor}\n` }, author), { code: 'CURSOR_INVALID' })
  await assert.rejects(db.service.topicPosts({ topicId: `${topicId}\n` }), { code: 'BAD_REQUEST' })

  const stale = db.snapshot().links.get(topicLinkIdFor(topicId, 'b'))
  assert.ok(stale)
  await db.remove('b', 'takenDown')
  db.snapshot().links.set(topicLinkIdFor(topicId, stale.postId), stale)
  db.advance(1)
  const latest = post('latest', startMs + 1, 'broadbandPlan')
  await db.publish(latest, await db.approve(latest, [{ topicId }]))
  const continuation = await db.service.topicPosts({ topicId, limit: 1, cursor }, author)
  assert.equal(continuation.asOfMs, startMs)
  assert.equal(continuation.items[0]?.postId, 'a')
  assert.equal(continuation.topic.publicPostCount, 4)
  assert.ok(continuation.nextCursor)
  const end = await db.service.topicPosts({ topicId, limit: 1, cursor: continuation.nextCursor }, author)
  assert.equal(end.nextCursor, null)
  assert.deepEqual(end.items.map(item => [item.postId, item.category]), [['d', 'broadbandPlan']])
  assert.deepEqual((await db.service.topicPosts({ topicId })).items.map(item => item.postId), ['latest', 'c', 'a', 'd'])
  await assert.rejects(db.service.topicPosts({ topicId: unrelated }), { code: 'NOT_FOUND' })
  db.advance(30 * 60 * 1000 - 1)
  await assert.rejects(db.service.topicPosts({ topicId, cursor }, author), { code: 'CURSOR_INVALID' })
})

test('候选只能扫描页大小五倍，游标可越过丢失、未审核和错配的父帖', async () => {
  const scanLimits: number[] = []
  const db = fixture({
    wrapStore(store) {
      return {
        ...store,
        async scanTopicLinks(query) {
          scanLimits.push(query.limit)
          return store.scanTopicLinks(query)
        },
      }
    },
  })
  const original = post('visible', startMs - 10)
  const topics = await db.publish(original, await db.approve(original, [{ name: '有效话题' }]))
  const [{ topicId }] = topics
  const candidates: Pick<TopicLink, 'postId' | 'publishedAtMs'>[] = [
    { postId: 'missing', publishedAtMs: startMs },
    { postId: 'pending', publishedAtMs: startMs - 1 },
    { postId: 'wrong-topic', publishedAtMs: startMs - 2 },
    { postId: 'moved', publishedAtMs: startMs - 3 },
    { postId: 'wrong-time', publishedAtMs: startMs - 4 },
  ]
  for (const candidate of candidates) {
    db.snapshot().links.set(topicLinkIdFor(topicId, candidate.postId), { ...candidate, topicId })
  }
  db.snapshot().posts.set('pending', { ...post('pending', startMs - 1), state: 'pending' })
  db.snapshot().posts.set('wrong-topic', post('wrong-topic', startMs - 2))
  db.snapshot().posts.set('moved', { ...post('moved', startMs - 3), state: 'takenDown' })
  db.snapshot().posts.set('wrong-time', { ...post('wrong-time', startMs - 5), topics })
  const first = await db.service.topicPosts({ topicId, limit: 1 })
  assert.deepEqual(first.items, [])
  assert.ok(first.nextCursor)
  const last = await db.service.topicPosts({ topicId, limit: 1, cursor: first.nextCursor })
  assert.deepEqual(last.items.map(item => item.postId), ['visible'])
  assert.equal(last.nextCursor, null)
  assert.deepEqual(scanLimits, [5, 5])
})
