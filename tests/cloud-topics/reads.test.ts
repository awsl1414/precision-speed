import type { WireRequest } from '../../server/adapters/cloudbase/business/request.ts'
import type { IdentityPort } from '../../server/modules/identity/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区话题领域套件共用 Node 原生测试运行器。
import { test } from 'node:test'
import { parseRequest } from '../../server/adapters/cloudbase/business/request.ts'
import { createCloudbaseTopicService } from '../../server/adapters/cloudbase/business/topic-assembly.ts'
import { createCloudbaseTopicStore } from '../../server/adapters/cloudbase/business/topic-store.ts'
import { handleTopicRequest, isTopicRequest, mapTopicCommunityError } from '../../server/adapters/cloudbase/business/topics.ts'
import { parseTopicSelections, topicIdFor } from '../../server/modules/community-topics/index.ts'
import { CommunityError } from '../../server/modules/community/contracts.ts'
import { actor, context, nowMs, postRecord, topicFixture, topicRecord } from './fixture.ts'

function assemble(fixture: ReturnType<typeof topicFixture>, now = () => nowMs) {
  const topics = createCloudbaseTopicService({ getDatabase: () => fixture.database, now, cursorSigningKey: new Uint8Array(32).fill(7) })
  const auth: Parameters<IdentityPort['authenticate']>[] = []
  const identity: Pick<IdentityPort, 'authenticate'> = {
    async authenticate(context, token) {
      auth.push([context, token])
      return context.openId === 'trusted' && token === 'valid'
        ? { ok: true, data: { ...actor, canModerate: true, expiresAtMs: nowMs + 1000 } }
        : { ok: false, code: 'AUTH_REQUIRED' }
    },
  }
  async function request(op: string, input: object, extra?: Partial<WireRequest>) {
    const parsed = parseRequest({ v: 1, op, input, ...extra })
    assert.ok(parsed.ok && isTopicRequest(parsed.request))
    return handleTopicRequest(parsed.request, context, identity, topics)
  }
  return { topics, auth, request }
}

test('search uses point equality, literal prefix and contains and orders matches by UTF-8', async () => {
  const fixture = topicFixture()
  const { request, auth, topics } = assemble(fixture)
  const entries = ['甲网', '甲路', 'Ａ甲', '𠀀甲', '光甲', '无匹配'].map(name => topicRecord(name))
  const exact = topicRecord('甲网')
  entries.push(topicRecord('甲网方案'), topicRecord('甲网热点', 0), topicRecord('校园甲网'))
  entries.forEach(fixture.seedTopic)

  const response = await request('community.topicSearch', { query: '#甲网', limit: 6 }, { sessionToken: 'valid' })
  assert.ok(response.ok && !('nextCursor' in response.data))
  assert.deepEqual(response.data.items.map(item => item.name), ['甲网', '甲网方案', '校园甲网'])
  assert.equal(response.data.exactTopicId, exact.topicId)
  assert.deepEqual(fixture.points[0], { name: 'topics', id: exact.topicId, transactional: false })
  assert.deepEqual(fixture.queries[0].ids, [topicIdFor('甲网方案')])
  assert.equal(auth.length, 0)
  assert.deepEqual((await topics.topicSearch({ query: '甲' })).items.map(item => item.name), [
    '甲网',
    '甲网方案',
    '甲路',
    '光甲',
    '校园甲网',
    'Ａ甲',
    '𠀀甲',
  ])
  assert.deepEqual((await topics.topicSearch({ query: '𠀀' })).items.map(item => item.name), ['𠀀甲'])
  const before = fixture.queries.length
  assert.deepEqual(await request('community.topicSearch', { query: '甲.*' }), {
    ok: false,
    error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'query', reason: 'characters' }] },
  })
  assert.equal(fixture.queries.length, before)
  assert.deepEqual(await createCloudbaseTopicStore(() => fixture.database)
    .probeTopicNames({ match: 'prefix', normalizedQuery: '甲.*', limit: 1, maxExamined: 400 }), {
    status: 'ok',
    topicIds: [],
    hasMore: false,
  })
})

test('name probes cap candidates, signal overflow only with another match, and fail retryably on uncertain exhaustion', async () => {
  const fixture = topicFixture()
  for (let i = 0; i <= 405; i++) {
    fixture.seedTopic(topicRecord(`Aa${String(i).padStart(3, '0')}`))
  }
  const store = createCloudbaseTopicStore(() => fixture.database)
  const ids = Array.from({ length: 102 }, (_, i) => topicIdFor(`aa${String(i).padStart(3, '0')}`))
  assert.deepEqual(await store.probeTopicNames({ match: 'prefix', normalizedQuery: 'aa', limit: 101, maxExamined: 400 }), {
    status: 'ok',
    topicIds: ids.slice(0, 101),
    hasMore: true,
  })
  assert.deepEqual(fixture.queries.flatMap(query => query.ids), ids)
  assert.deepEqual(fixture.queries.map(query => query.limit), [100, 2])
  for (const query of fixture.queries) {
    assert.deepEqual(query.order, [['normalizedName', 'asc'], ['_id', 'asc']])
  }

  fixture.queries.length = 0
  assert.deepEqual(await store.probeTopicNames({ match: 'contains', normalizedQuery: 'a0', limit: 2, maxExamined: 400 }), {
    status: 'ok',
    topicIds: ids.slice(0, 2),
    hasMore: true,
  })
  assert.equal(fixture.queries.length, 1)
  fixture.queries.length = 0
  fixture.seedTopic(topicRecord('尾部目标'))
  assert.deepEqual(await assemble(fixture).request('community.topicSearch', { query: '目标' }), {
    ok: false,
    error: { code: 'UNAVAILABLE', retryable: true },
  })
  assert.deepEqual(fixture.queries.map(query => query.ids.length), [0, 100, 100, 100, 100])
  assert.equal(new Set(fixture.queries.flatMap(query => query.ids)).size, 400)
})

test('link pages enforce time, topic and both stable composite orders across database pages', async () => {
  const fixture = topicFixture()
  const primary = topicRecord('同时间甲')
  const other = topicRecord('同时间乙')
  const ids = Array.from({ length: 121 }, (_, i) => `post${String(i).padStart(3, '0')}`)
  for (const postId of ids) {
    fixture.seedLink({ topicId: primary.topicId, postId, publishedAtMs: nowMs })
  }
  fixture.seedLink({ topicId: primary.topicId, postId: 'old', publishedAtMs: nowMs - 1 })
  fixture.seedLink({ topicId: primary.topicId, postId: 'future', publishedAtMs: nowMs + 1 })
  fixture.seedLink({ topicId: other.topicId, postId: 'other', publishedAtMs: nowMs })
  const store = createCloudbaseTopicStore(() => fixture.database)
  const page = await store.scanTopicLinks({ topicId: primary.topicId, asOfMs: nowMs, limit: 115, after: null })
  assert.deepEqual(page.links.map(link => link.postId), ids.toReversed().slice(0, 115))
  assert.equal(page.hasMore, true)
  const last = page.links.at(-1)
  assert.ok(last)
  const tail = await store.scanTopicLinks({ topicId: primary.topicId, asOfMs: nowMs, limit: 15, after: [last.publishedAtMs, last.postId] })
  assert.deepEqual(tail.links.map(link => link.postId), [...ids.slice(0, 6).reverse(), 'old'])
  assert.equal(tail.hasMore, false)
  assert.deepEqual(fixture.queries.map(query => query.limit), [100, 16, 16])
  assert.deepEqual(fixture.queries[0].order, [['publishedAtMs', 'desc'], ['postId', 'desc']])

  fixture.queries.length = 0
  const first = await store.scanRecentTopicLinks({ asOfMs: nowMs, limit: 120, after: null })
  assert.equal(first.hasMore, true)
  const rest = await store.scanRecentTopicLinks({ asOfMs: nowMs, limit: 10, after: first.links.at(-1) ?? null })
  assert.equal(rest.hasMore, false)
  const expected = primary.topicId < other.topicId ? [...ids, 'other', 'old'] : ['other', ...ids, 'old']
  assert.deepEqual([...first.links, ...rest.links].map(link => link.postId), expected)
  assert.deepEqual(fixture.queries[0].order, [['publishedAtMs', 'desc'], ['topicId', 'asc'], ['postId', 'asc']])
})

test('recent topics skip stale parents, deduplicate topics, and return retryable failure after 400 candidates', async () => {
  const fixture = topicFixture()
  const first = topicRecord('近期甲')
  const second = topicRecord('近期乙')
  const { topics, request } = assemble(fixture)
  for (const topic of [first, second]) {
    fixture.seedTopic(topic)
  }
  for (const [topic, postId, publishedAtMs] of [
    [first, 'a', nowMs - 1],
    [first, 'b', nowMs - 2],
    [second, 'c', nowMs - 3],
  ] as const) {
    fixture.seedPost(postRecord(postId, { publishedAtMs, topics: [topic] }))
    fixture.seedLink({ topicId: topic.topicId, postId, publishedAtMs })
  }
  fixture.seedLink({ topicId: second.topicId, postId: 'removed', publishedAtMs: nowMs })
  assert.deepEqual((await topics.topicSearch({ query: '#', limit: 2 })).items.map(topic => topic.name), ['近期甲', '近期乙'])
  for (let i = 0; i < 400; i++) {
    fixture.seedLink({ topicId: second.topicId, postId: `ghost-${i}`, publishedAtMs: nowMs })
  }
  fixture.points.length = 0
  assert.deepEqual(await request('community.topicSearch', { limit: 2 }), { ok: false, error: { code: 'UNAVAILABLE', retryable: true } })
  assert.equal(fixture.points.length, 400)
  assert.ok(fixture.points.every(entry => entry.name === 'posts' && !entry.transactional))
})

test('aggregation rechecks published time and membership, advances past stale candidates and binds cursor to verified actor', async () => {
  let time = nowMs
  const fixture = topicFixture()
  const { request, topics, auth } = assemble(fixture, () => time)
  const topic = topicRecord('聚合测试', 2)
  const old = topicRecord('旧话题', 0)
  fixture.seedTopic(topic)
  fixture.seedTopic(old)
  const refs = [topic, topicRecord('其他话题'), topicRecord('附加话题')].map(({ topicId, name }) => ({ topicId, name }))
  const states = ['deleted', 'takenDown', 'wrong-time', 'wrong-topic', 'legacy', 'visible', 'visible-later']
  for (const [index, postId] of states.entries()) {
    const publishedAtMs = nowMs - index
    fixture.seedLink({ topicId: topic.topicId, postId, publishedAtMs })
    const post = postRecord(postId, { publishedAtMs, topics: refs, imageIds: ['image-1', 'image-2'] })
    if (postId === 'deleted' || postId === 'takenDown') {
      fixture.seedPost({ ...post, state: postId })
    }
    else if (postId === 'wrong-time') {
      fixture.seedPost({ ...post, publishedAtMs: publishedAtMs + 1 })
    }
    else if (postId === 'wrong-topic') {
      fixture.seedPost({ ...post, topics: refs.slice(1) })
    }
    else {
      fixture.seedPost(postId === 'legacy' ? postRecord(postId, { publishedAtMs }) : post)
    }
  }
  const empty = await request('community.topicPosts', { topicId: topic.topicId, limit: 1 }, { sessionToken: 'valid' })
  assert.ok(empty.ok && 'nextCursor' in empty.data && empty.data.nextCursor)
  assert.deepEqual(empty.data.items, [])
  const { nextCursor } = empty.data
  time += 100
  fixture.seedPost(postRecord('new', { publishedAtMs: time, topics: refs }))
  fixture.seedLink({ topicId: topic.topicId, postId: 'new', publishedAtMs: time })
  const page = await request('community.topicPosts', { topicId: topic.topicId, cursor: nextCursor, limit: 2 }, { sessionToken: 'valid' })
  assert.ok(page.ok && 'nextCursor' in page.data)
  const [item] = page.data.items
  assert.deepEqual(page.data.items.map(post => post.postId), ['visible', 'visible-later'])
  assert.equal(page.data.asOfMs, nowMs)
  assert.equal(page.data.nextCursor, null)
  assert.deepEqual(item, {
    postId: 'visible',
    category: 'networkExperience',
    title: '网络体验',
    excerpt: '正文',
    nickname: actor.nickname,
    publishedAtMs: nowMs - 5,
    replyCount: 2,
    topics: refs.slice(0, 2),
    moreTopics: 1,
    imageCount: 2,
    coverImageId: 'image-1',
    mine: true,
  })
  assert.deepEqual(await request('community.topicPosts', { topicId: topic.topicId, cursor: nextCursor }, { sessionToken: 'invalid' }), {
    ok: false,
    error: { code: 'CURSOR_INVALID', retryable: false },
  })
  assert.equal(auth.length, 3)
  assert.ok((await topics.topicPosts({ topicId: topic.topicId })).items.every(item => !('mine' in item)))
  assert.deepEqual(await topics.topicPosts({ topicId: old.topicId }), {
    topic: { topicId: old.topicId, name: old.name, publicPostCount: 0 },
    items: [],
    nextCursor: null,
    asOfMs: time,
  })
  assert.deepEqual(await topics.topicSearch({ query: old.name }), { items: [] })
})

test('strict point reads are bounded and tolerate absence while unexpected rows and SDK failures fail closed', async () => {
  const fixture = topicFixture()
  const data = Array.from({ length: 41 }, (_, i) => topicRecord(`家庭网${i}`))
  data.forEach(fixture.seedTopic)
  const store = createCloudbaseTopicStore(() => fixture.database)
  const ids = data.map(topic => topic.topicId)
  assert.equal((await store.getTopics([...ids, ids[0], topicIdFor('不存在')])).size, 41)
  assert.equal(fixture.points.length, 42)
  assert.equal(fixture.calls.maxReadConcurrency, 20)
  assert.equal(fixture.queries.length, 0)

  const { request } = assemble(fixture)
  fixture.hooks.afterQuery = (name, rows) => {
    if (name === 'topics' && rows.length > 0) {
      rows[0]._id = 'wrong-key'
    }
  }
  assert.deepEqual(await request('community.topicSearch', { query: '家庭网' }), { ok: false, error: { code: 'UNAVAILABLE', retryable: true } })
  fixture.hooks.beforeRead = () => {
    throw new Error('SDK timeout with private config')
  }
  assert.deepEqual(await request('community.topicPosts', { topicId: ids[0] }), { ok: false, error: { code: 'UNAVAILABLE', retryable: true } })
})

test('index candidates cannot expose topics or posts removed before the authoritative point reads', async () => {
  const fixture = topicFixture()
  const { topics } = assemble(fixture)
  const topic = topicRecord('甲网热点')
  fixture.seedTopic(topic)
  fixture.hooks.afterQuery = (name, rows) => {
    if (name === 'topics' && rows.length) {
      fixture.seedTopic({ ...topic, publicPostCount: 0, discoverable: false })
    }
  }
  assert.deepEqual(await topics.topicSearch({ query: '甲网' }), { items: [] })

  const post = postRecord('removed-during-query', { topics: [{ topicId: topic.topicId, name: topic.name }] })
  fixture.seedTopic(topic)
  fixture.seedPost(post)
  fixture.seedLink({ topicId: topic.topicId, postId: post.postId, publishedAtMs: post.publishedAtMs })
  fixture.hooks.afterQuery = (name, rows) => {
    if (name === 'topic_links' && rows.length) {
      fixture.seedPost({ ...post, state: 'takenDown' })
      fixture.seedTopic({ ...topic, publicPostCount: 0, discoverable: false })
    }
  }
  const page = await topics.topicPosts({ topicId: topic.topicId })
  assert.deepEqual(page.items, [])
  assert.equal(page.topic.publicPostCount, 0)
})

test('V1 recognizes both reads, rejects extra input and mutation, and keeps topic issue positions', async () => {
  assert.equal(isTopicRequest({ v: 1, op: 'toString', input: {} }), false)
  const { request } = assemble(topicFixture())
  for (const [op, input, extra, field, reason] of [
    ['community.topicSearch', { actor: 'forged' }, {}, 'input', 'unknown_field'],
    ['community.topicPosts', { topicId: 'missing' }, {}, 'topicId', 'invalid'],
    ['community.topicSearch', {}, { mutation: { requestId: 'read', startedAtMs: nowMs } }, 'mutation', 'unexpected_mutation'],
  ] as const) {
    assert.deepEqual(await request(op, input, extra), {
      ok: false,
      error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field, reason }] },
    })
  }
  assert.throws(() => parseTopicSelections([{ name: '合法名称' }, {}, { name: '.*' }, { name: '' }]), (error) => {
    assert.ok(error instanceof CommunityError)
    assert.deepEqual(mapTopicCommunityError(error), {
      code: 'BAD_REQUEST',
      retryable: false,
      issues: [{ field: 'topics', reason: 'invalid', index: 1 }, { field: 'topics', reason: 'characters', index: 2 }, { field: 'topics', reason: 'required', index: 3 }],
    })
    return true
  })
})
