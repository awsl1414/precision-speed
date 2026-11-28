import type { TopicApproval } from '../../server/modules/community-topics/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区话题领域套件共用 Node 原生测试运行器。
import { test } from 'node:test'
import { cloudbaseCommunityTopicTransactions, createCloudbaseTopicService } from '../../server/adapters/cloudbase/business/topic-assembly.ts'
import { createCloudbaseTopicStore } from '../../server/adapters/cloudbase/business/topic-store.ts'
import {
  attachPublicTopics,
  confirmTopicSubmission,
  parseTopicSelections,
  prepareTopicSubmission,
  removePublicTopics,
  replacePublicTopics,
  topicLinkIdFor,
} from '../../server/modules/community-topics/index.ts'
import { CommunityError } from '../../server/modules/community/contracts.ts'
import { actor, nowMs, postRecord, topicFixture, topicRecord } from './fixture.ts'

function assemble() {
  const fixture = topicFixture()
  const getDatabase = () => fixture.database
  const service = createCloudbaseTopicService({ getDatabase, now: () => nowMs, cursorSigningKey: new Uint8Array(32).fill(1) })
  const store = createCloudbaseTopicStore(getDatabase)
  const reviewed: string[] = []
  const review = {
    store,
    async reviewTopicName(_actor: typeof actor, name: string) {
      reviewed.push(name)
      return 'pass' as const
    },
  }
  return { ...fixture, service, store, reviewed, review }
}

function receipt(postId: string) {
  return { payloadDigest: 'digest', purgeAtMs: nowMs + 1000, result: { targetId: postId } }
}

test('conflicting first publications retry both ports against one snapshot and replay the receipt without double-counting', async () => {
  const fixture = assemble()
  const { database, service, store, review, calls, documents, reviewed, points } = fixture
  const first = postRecord('text-a')
  const second = postRecord('text-b')
  const [approvalA, approvalB] = await Promise.all([
    prepareTopicSubmission(review, actor, first, parseTopicSelections([{ name: 'Fiber网' }])),
    prepareTopicSubmission(review, actor, second, parseTopicSelections([{ name: 'FIBER网' }])),
  ])
  const { topicId } = topicRecord('Fiber网')
  async function publish(post: typeof first, approval: TopicApproval) {
    return database.runTransaction(async (raw) => {
      const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
      const key = `submit-${post.postId}`
      if (await community.getReceipt(key)) {
        return
      }
      assert.equal(await community.getPost(post.postId), null)
      const refs = await attachPublicTopics(topics, post, approval)
      await community.putPost({ ...post, topics: refs })
      await community.putReceipt(key, receipt(post.postId))
    }, 3)
  }

  await Promise.all([publish(first, approvalA), publish(second, approvalB)])
  assert.equal(calls.conflicts, 1)
  assert.equal(calls.attempts, 3)
  assert.deepEqual(reviewed, ['Fiber网', 'FIBER网'])
  assert.equal(points.filter(point => point.name === 'topics' && point.id === topicId && point.transactional).length, 3)
  const stored = await store.getTopic(topicId)
  assert.ok(stored)
  assert.equal(stored.publicPostCount, 2)
  assert.equal(stored.name, 'Fiber网')
  assert.deepEqual((await service.topicPosts({ topicId })).items.map(item => item.topics), [
    [{ topicId, name: stored.name }],
    [{ topicId, name: stored.name }],
  ])
  assert.equal(documents.size, 7)
  await publish(first, approvalA)
  assert.equal((await store.getTopic(topicId))?.publicPostCount, 2)
})

test('same transaction discards topics, links, parent, and receipt after a failed write', async () => {
  const { database, store, review, documents } = assemble()
  const post = postRecord('failed')
  const approval = await prepareTopicSubmission(review, actor, post, parseTopicSelections([{ name: '回滚测试' }]))
  const { topicId } = approval.topics[0]
  await assert.rejects(database.runTransaction(async (raw) => {
    const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
    const refs = await attachPublicTopics(topics, post, approval)
    await community.putPost({ ...post, topics: refs })
    await community.putReceipt('broken', receipt(post.postId))
    throw new Error('last write failed')
  }, 3), /last write failed/u)
  assert.equal(documents.size, 0)
  assert.equal(await store.getTopic(topicId), null)
  assert.equal((await store.getPosts([post.postId])).size, 0)
})

test('read-only confirmation tracks a missing key and retries when another transaction publishes that topic', async () => {
  const { database, review, calls, hooks, seedTopic, documents } = assemble()
  const post = { ...postRecord('pending'), state: 'pending' as const }
  const approval = await prepareTopicSubmission(review, actor, post, parseTopicSelections([{ name: 'FiBer测试' }]))
  const winning = topicRecord('Fiber测试')
  hooks.beforeCommit = (written) => {
    assert.deepEqual([...written], ['posts/pending'])
    if (calls.attempts === 1) {
      seedTopic(winning)
    }
  }
  await database.runTransaction(async (raw) => {
    const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
    await confirmTopicSubmission(topics, post, approval)
    await community.putPost(post)
  }, 3)
  assert.equal(calls.conflicts, 1)
  assert.equal(calls.attempts, 2)
  assert.equal(documents.size, 2)
  assert.equal(documents.get(`topics/${winning.topicId}`)?.name, winning.name)
})

test('pending image approval stays private and is attached only to the matching published revision', async () => {
  const { database, documents, store, service, review } = assemble()
  const post = postRecord('image', { imageIds: ['image-1'], revision: 2 })
  const { publishedAtMs: _publishedAtMs, ...postFields } = post
  const approval = await prepareTopicSubmission(review, actor, post, parseTopicSelections([{ name: '带图话题' }]))
  const [{ topicId }] = approval.topics
  await database.runTransaction(async (raw) => {
    const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
    await confirmTopicSubmission(topics, post, approval)
    await community.putPost({ ...postFields, state: 'pending' })
    await raw.collection('fixture_approvals').add({ data: { _id: post.postId, approval } })
    await community.putReceipt('image-submit', receipt(post.postId))
  }, 3)
  assert.equal(await store.getTopic(topicId), null)
  assert.deepEqual(await service.topicSearch({ query: '带图话题' }), { items: [] })

  async function approveLastAsset(revision: number) {
    return database.runTransaction(async (raw) => {
      const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
      const pending = await community.getPost(post.postId)
      const { data } = await raw.collection('fixture_approvals').doc(post.postId).get()
      if (pending?.revision !== revision || pending.state !== 'pending' || !data || typeof data !== 'object' || !('approval' in data)) {
        return
      }
      const next = { ...pending, state: 'published' as const, publishedAtMs: nowMs }
      const refs = await attachPublicTopics(topics, next, data.approval as TopicApproval)
      await community.putPost({ ...next, topics: refs })
      await raw.collection('fixture_effects').add({ data: { _id: 'image-published', revision } })
    }, 3)
  }

  await approveLastAsset(1)
  assert.equal(await store.getTopic(topicId), null)
  await approveLastAsset(2)
  await approveLastAsset(2)
  assert.equal((await store.getTopic(topicId))?.publicPostCount, 1)
  const [item] = (await service.topicPosts({ topicId })).items
  assert.equal(item.imageCount, 0)
  assert.equal(item.coverImageId, undefined)
  assert.equal(documents.get('fixture_effects/image-published')?.revision, 2)
  await assert.rejects(database.runTransaction(async (raw) => {
    const { topics } = cloudbaseCommunityTopicTransactions(raw)
    await attachPublicTopics(topics, { ...post, revision: 3 }, approval)
  }, 3), { code: 'CONFLICT' })
})

test('publish replacement, author deletion and maintenance takedown remove the correct links in the writing transaction', async () => {
  const { database, store, review, documents, hooks } = assemble()
  const alpha = topicRecord('测试甲')
  const beta = topicRecord('测试乙')
  const { topicId } = alpha
  const original = postRecord('replace-delete')
  const second = postRecord('take-down')
  for (const draft of [original, second]) {
    const approval = await prepareTopicSubmission(review, actor, draft, parseTopicSelections([{ name: alpha.name }]))
    await database.runTransaction(async (raw) => {
      const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
      await community.putPost({ ...draft, topics: await attachPublicTopics(topics, draft, approval) })
    }, 3)
  }
  const next = postRecord(original.postId, { revision: 2 })
  const approval = await prepareTopicSubmission(review, actor, next, parseTopicSelections([{ name: beta.name }]))
  await database.runTransaction(async (raw) => {
    const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
    const previous = await community.getPost(original.postId)
    assert.ok(previous)
    await community.putPost({ ...next, topics: await replacePublicTopics(topics, previous, next, approval) })
  }, 3)

  async function remove(postId: string, state: 'deleted' | 'takenDown', expectedRevision: number) {
    return database.runTransaction(async (raw) => {
      const { community, topics } = cloudbaseCommunityTopicTransactions(raw)
      if (await community.getReceipt(state + postId)) {
        return
      }
      const previous = await community.getPost(postId)
      if (!previous || previous.revision !== expectedRevision || previous.state !== 'published'
        || (state === 'deleted' && previous.ownerId !== actor.userId)) {
        throw new CommunityError('CONFLICT')
      }
      await removePublicTopics(topics, previous)
      await community.putPost({ ...previous, state, revision: previous.revision + 1, replyCount: 0 })
      await community.putReceipt(state + postId, receipt(postId))
      await raw.collection('fixture_effects').add({ data: { _id: state + postId, state } })
    }, 3)
  }

  assert.equal((await store.getTopic(topicId))?.publicPostCount, 1)
  assert.equal(documents.has(`topic_links/${topicLinkIdFor(topicId, original.postId)}`), false)
  await remove(original.postId, 'deleted', 2)
  await remove(original.postId, 'deleted', 2)
  assert.equal((await store.getTopic(beta.topicId))?.publicPostCount, 0)
  assert.equal(documents.get(`fixture_effects/deleted${original.postId}`)?.state, 'deleted')
  await assert.rejects(remove(second.postId, 'takenDown', 2), { code: 'CONFLICT' })
  hooks.beforeCommit = () => {
    throw new Error('report write failed')
  }
  await assert.rejects(remove(second.postId, 'takenDown', 1), /report write failed/u)
  assert.equal((await store.getTopic(topicId))?.publicPostCount, 1)
  assert.equal((await store.getPosts([second.postId])).get(second.postId)?.state, 'published')
  hooks.beforeCommit = undefined
  await remove(second.postId, 'takenDown', 1)
  const otherInstance = createCloudbaseTopicService({
    getDatabase: () => database,
    now: () => nowMs,
    cursorSigningKey: new Uint8Array(32).fill(1),
  })
  assert.deepEqual(await otherInstance.topicPosts({ topicId }), {
    topic: { topicId, name: alpha.name, publicPostCount: 0 },
    items: [],
    nextCursor: null,
    asOfMs: nowMs,
  })
  assert.deepEqual(await otherInstance.topicSearch({ query: alpha.name }), { items: [] })
})
