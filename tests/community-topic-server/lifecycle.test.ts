import type { PostRecord } from '../../server/modules/community/contracts.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区 V1 套件共用 Node 原生运行器。
import { test } from 'node:test'
import { attachPublicTopics, confirmTopicSubmission, parseTopicSelections, removePublicTopics, replacePublicTopics, topicIdFor } from '../../server/modules/community-topics/index.ts'
import { CommunityError } from '../../server/modules/community/contracts.ts'
import { fixture, post, startMs } from './fixture.ts'

test('两个同名 Unicode 新候选并发公开，共用确定键和首次已提交的显示名', async () => {
  const db = fixture()
  const first = post('first')
  const second = post('second', startMs, 'broadbandPlan')
  const [firstApproval, secondApproval] = await Promise.all([
    db.approve(first, [{ name: '　# Cafe\u0301 Straße\u0085' }, { name: 'CAFÉ STRASSE' }]),
    db.approve(second, [{ name: 'CAFÉ STRASSE' }]),
  ])
  const topicId = topicIdFor('café strasse')
  const [firstRefs, secondRefs] = await Promise.all([db.publish(first, firstApproval), db.publish(second, secondApproval)])
  assert.equal(db.conflicts(), 1)
  assert.deepEqual(firstRefs, [{ topicId, name: 'Café Straße' }])
  assert.deepEqual(secondRefs, firstRefs)
  assert.deepEqual(db.reviewCalls, ['Café Straße', 'CAFÉ STRASSE'])
  assert.equal(db.snapshot().topics.size, 1)
  assert.equal(db.snapshot().links.size, 2)
  await db.publish(second, secondApproval)
  assert.deepEqual(await db.service.topicSearch({ query: '# CAFÉ STRASSE' }), {
    items: [{ topicId, name: 'Café Straße', publicPostCount: 2 }],
    exactTopicId: topicId,
  })
})

test('图片审核只保留当版批准，落库公开与计数随父帖一起回滚', async () => {
  const db = fixture()
  const published = { ...post('with-picture'), imageIds: ['image-1'], revision: 2 }
  const pending: PostRecord = { ...published, state: 'pending', publishedAtMs: undefined }
  const approval = await db.approve(pending, [{ name: '审核中' }])
  await db.transact(async (tx) => {
    await confirmTopicSubmission(tx, pending, approval)
    tx.putPost(pending)
  })
  assert.deepEqual(await db.service.topicSearch({}), { items: [] })
  assert.equal(db.snapshot().topics.size, 0)
  assert.equal(db.snapshot().links.size, 0)
  await assert.rejects(db.publish({ ...published, revision: 3 }, approval), { code: 'CONFLICT' })
  await assert.rejects(db.publish({ ...published, postId: 'other-picture' }, approval), { code: 'CONFLICT' })
  await assert.rejects(db.transact(async (tx) => {
    const topics = await attachPublicTopics(tx, published, approval)
    tx.putPost({ ...published, topics })
    throw new Error('帖子事务失败')
  }), /帖子事务失败/)
  assert.equal(db.snapshot().posts.get(published.postId)?.state, 'pending')
  assert.equal(db.snapshot().topics.size, 0)
  assert.equal(db.snapshot().links.size, 0)
  await db.publish(published, approval)
  assert.deepEqual(db.reviewCalls, ['审核中'])
  const topicId = topicIdFor('审核中')
  const page = await db.service.topicPosts({ topicId })
  assert.equal(page.topic.publicPostCount, 1)
  assert.equal(page.items[0]?.coverImageId, 'image-1')
  assert.equal(page.items[0]?.imageCount, 1)
})

test('替换保留主话题顺序和计数，删除与下架保留零帖标题和入口', async () => {
  const db = fixture()
  const first = post('first')
  const second = post('second')
  const [fiber, schedule, network] = ['光纤网络', '套餐推荐', '网络测速'].map(topicIdFor)
  await db.publish(first, await db.approve(first, [{ name: '光纤网络' }, { name: '套餐推荐' }, { name: '网络测速' }]))
  await db.publish(second, await db.approve(second, [{ topicId: fiber }]))
  const firstPage = await db.service.topicPosts({ topicId: fiber })
  const firstSummary = firstPage.items.find(item => item.postId === first.postId)
  assert.deepEqual(firstSummary?.topics.map(topic => topic.topicId), [fiber, schedule])
  assert.equal(firstSummary?.moreTopics, 1)

  const replacement = { ...first, revision: 2 }
  const approval = await db.approve(replacement, [{ topicId: network }, { topicId: fiber }, { name: '光纤网络' }])
  await db.transact(async (tx) => {
    const previous = tx.getPost(first.postId)
    assert.ok(previous)
    const topics = await replacePublicTopics(tx, previous, replacement, approval)
    assert.deepEqual(topics.map(topic => topic.topicId), [network, fiber])
    tx.putPost({ ...replacement, topics })
  })
  assert.equal(db.snapshot().topics.get(fiber)?.publicPostCount, 2)
  assert.equal(db.snapshot().topics.get(network)?.publicPostCount, 1)
  assert.equal(db.snapshot().topics.get(schedule)?.publicPostCount, 0)
  assert.deepEqual(db.reviewCalls, ['光纤网络', '套餐推荐', '网络测速'])

  await assert.rejects(db.transact(async (tx) => {
    const previous = tx.getPost(first.postId)
    assert.ok(previous)
    await removePublicTopics(tx, previous)
    tx.putPost({ ...previous, state: 'takenDown' })
    throw new Error('维护事务失败')
  }), /维护事务失败/)
  assert.equal(db.snapshot().topics.get(fiber)?.publicPostCount, 2)
  assert.equal(db.snapshot().posts.get(first.postId)?.state, 'published')
  await db.remove(first.postId, 'takenDown')
  await db.remove(second.postId, 'deleted')
  await db.remove(second.postId, 'deleted')
  assert.equal(db.snapshot().links.size, 0)
  assert.deepEqual(await db.service.topicSearch({ query: '光纤网络' }), { items: [] })
  assert.deepEqual(await db.service.topicSearch({}), { items: [] })
  assert.deepEqual(await db.service.topicPosts({ topicId: fiber }), {
    topic: { topicId: fiber, name: '光纤网络', publicPostCount: 0 },
    items: [],
    nextCursor: null,
    asOfMs: startMs,
  })
  const third = post('third')
  await db.publish(third, await db.approve(third, [{ topicId: fiber }]))
  assert.equal((await db.service.topicPosts({ topicId: fiber })).items[0]?.postId, 'third')
  assert.deepEqual(db.reviewCalls, ['光纤网络', '套餐推荐', '网络测速'])
})

test('校验及审核问题保留原输入序号，已知名称跳过审核须在事务内复核', async () => {
  assert.throws(
    () => parseTopicSelections([{ name: '字' }, { name: '##网络' }, { topicId: 'invalid' }, { name: '' }]),
    (error: unknown) => {
      assert.ok(error instanceof CommunityError)
      assert.equal(error.code, 'BAD_REQUEST')
      assert.deepEqual(error.issues, [
        { field: 'topics', index: 0, reason: 'length' },
        { field: 'topics', index: 1, reason: 'characters' },
        { field: 'topics', index: 2, reason: 'invalid' },
        { field: 'topics', index: 3, reason: 'required' },
      ])
      return true
    },
  )
  assert.throws(() => parseTopicSelections(Array.from({ length: 6 }, () => ({ name: '测速' }))), { code: 'BAD_REQUEST' })
  const db = fixture({
    async reviewTopicName(_, name) {
      if (name === '服务异常') {
        throw new Error('平台超时')
      }
      return name === '拒绝话题' ? 'rejected' : 'pass'
    },
  })
  const first = post('first')
  await assert.rejects(db.approve(first, [{ name: '可用话题' }, { name: '可用话题' }, { name: '拒绝话题' }]), {
    code: 'CONTENT_REJECTED',
    issues: [{ field: 'topics', index: 2, reason: 'rejected' }],
  })
  await assert.rejects(db.approve(first, [{ name: '服务异常' }]), { code: 'REVIEW_UNAVAILABLE', retryable: true })
  const initial = await db.approve(first, [{ name: '可用话题' }])
  assert.equal(db.snapshot().topics.size, 0)
  const [{ topicId }] = await db.publish(first, initial)
  const second = post('second')
  const known = await db.approve(second, [{ name: '可用话题' }])
  assert.equal(known.topics[0]?.reviewedNewName, false)
  db.snapshot().topics.delete(topicId)
  await assert.rejects(db.publish(second, known), { code: 'CONFLICT' })
  await assert.rejects(db.approve(second, [{ topicId }]), {
    code: 'BAD_REQUEST',
    issues: [{ field: 'topics', index: 0, reason: 'invalid' }],
  })
})
