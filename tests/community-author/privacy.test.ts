import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 服务端契约用例由 Node 原生测试运行器统一执行。
import { test } from 'node:test'
import { topicIdFor } from '../../server/modules/community-topics/index.ts'
import { communityDraftPostId } from '../../server/modules/community/index.ts'
import { initialTime } from '../cloud-community-route/cloudbase-fixture.ts'
import { accountA, accountB, authorFixture } from './fixture.ts'

const required = { ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } }
const missing = { ok: false, error: { code: 'NOT_FOUND', retryable: false } }

test('作者接口要求绑定当前微信上下文的有效会话，外人看不到任何状态', async () => {
  const fixture = authorFixture()
  const a = await fixture.login()
  const b = await fixture.login(accountB)
  const draftId = 'same-draft-on-two-accounts'
  const postId = communityDraftPostId(a.actor.userId, draftId)
  fixture.seed(postId, a.actor.userId, { imageIds: ['pending-private-image'] })
  fixture.seed(communityDraftPostId(b.actor.userId, draftId), a.actor.userId, { state: 'rejected' })

  const mine = { v: 1, op: 'community.mine', input: {}, OPENID: accountA.openId }
  const detail = { v: 1, op: 'community.myPost', input: { postId } }
  const status = { v: 1, op: 'community.draftStatus', input: { draftId } }
  for (const event of [mine, detail, status]) {
    assert.deepEqual(await fixture.call(event), required)
    assert.deepEqual(await fixture.call({ ...event, sessionToken: a.sessionToken }, accountB), required)
    assert.deepEqual(await fixture.call({ ...event, sessionToken: a.sessionToken }, { ...accountA, environmentId: 'different' }), required)
  }
  assert.deepEqual(await fixture.call({ ...detail, sessionToken: b.sessionToken }, accountB), missing)
  assert.deepEqual(await fixture.call({ ...status, sessionToken: b.sessionToken }, accountB), { ok: true, data: { post: null } })
  assert.deepEqual(await fixture.call({ ...mine, sessionToken: b.sessionToken }, accountB), {
    ok: true,
    data: { items: [], asOfMs: fixture.now(), nextCursor: null },
  })
  const result = await fixture.call({ ...detail, sessionToken: a.sessionToken })
  assert.ok(result.ok && 'state' in result.data && result.data.state === 'pending')
  assert.deepEqual(result.data.imageIds, ['pending-private-image'])
  assert.equal('ownerId' in result.data, false)

  const bad = await fixture.call({ ...detail, input: { postId, ownerId: a.actor.userId }, sessionToken: b.sessionToken }, accountB)
  assert.deepEqual(bad, { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'input', reason: 'unknown_field' }] } })
  const mutation = await fixture.call({ ...detail, sessionToken: a.sessionToken, mutation: fixture.mutation('unexpected') })
  assert.ok(!mutation.ok && mutation.error.code === 'BAD_REQUEST')

  assert.ok((await fixture.identity.close(accountA, a.sessionToken)).ok)
  assert.deepEqual(await fixture.call({ ...mine, sessionToken: a.sessionToken }), required)
  fixture.advance(7 * 24 * 60 * 60 * 1000)
  assert.deepEqual(await fixture.call({ ...mine, sessionToken: b.sessionToken }, accountB), required)
})

const attachment = {
  nodeLabel: '分享节点',
  source: 'userShared',
  downloadBps: 31_000_000,
  uploadBps: 9_000_000,
  latencyMs: 17.5,
  networkType: 'wifi',
}
const allowedTopic = { topicId: topicIdFor('宽带'), name: '宽带' }
const hiddenTopic = { topicId: topicIdFor('未授权'), name: '未授权' }
const content = {
  imageIds: ['private-first', 'cover', 'last'],
  topics: [{ ...allowedTopic, normalizedName: '内部比较键' }, hiddenTopic],
  attachment: { ...attachment, scoreKey: 'internal-key', report: { ip: 'internal-ip' }, nodeId: 'internal-node', methodId: 'internal-method' },
}

test('已发布只投影当前版本的核验引用以及发帖成绩快照', async () => {
  const requests: unknown[] = []
  const fixture = authorFixture(async (request) => {
    requests.push(request)
    return { imageIds: ['last', 'cover', 'not-in-this-post'], topicIds: [allowedTopic.topicId], attachment: true }
  })
  const { actor } = await fixture.login()
  fixture.seed('published', actor.userId, { ...content, state: 'published', revision: 2, publishedAtMs: initialTime })
  const expected = { postId: 'published', title: '帖子 published', submittedAtMs: initialTime - 1, revision: 2, state: 'published', imageCount: 2, coverImageId: 'cover' }
  assert.deepEqual(await fixture.authorReads.myPost({ postId: 'published' }, actor), {
    ...expected,
    publishedAtMs: initialTime,
    category: 'networkExperience',
    body: '网络体验',
    imageIds: ['cover', 'last'],
    topics: [allowedTopic],
    attachment,
  })
  assert.deepEqual((await fixture.authorReads.mine({}, actor)).items, [expected])
  assert.deepEqual(requests, [
    {
      postId: 'published',
      ownerId: actor.userId,
      revision: 2,
      imageIds: content.imageIds,
      topicIds: [allowedTopic.topicId, hiddenTopic.topicId],
      hasAttachment: true,
    },
    { postId: 'published', ownerId: actor.userId, revision: 2, imageIds: content.imageIds, topicIds: [], hasAttachment: false },
  ])

  const ungated = authorFixture()
  const other = await ungated.login()
  ungated.seed('published', other.actor.userId, { ...content, state: 'published', revision: 2, publishedAtMs: initialTime })
  const { coverImageId: _cover, ...base } = expected
  const ungatedDetail = await ungated.authorReads.myPost({ postId: 'published' }, other.actor)
  assert.deepEqual(ungatedDetail, {
    ...base,
    publishedAtMs: initialTime,
    category: 'networkExperience',
    body: '网络体验',
    imageCount: 0,
    imageIds: [],
    topics: [],
  })
  fixture.seed('raw-report', actor.userId, { state: 'published', publishedAtMs: initialTime, attachment: { v: 1, roundId: 'raw-report', ...attachment, nodeLabel: undefined } })
  assert.equal('attachment' in await fixture.authorReads.myPost({ postId: 'raw-report' }, actor), false)
})

test('私有状态保留当版内容和问题位置，下架只保留识别字段', async () => {
  const fixture = authorFixture(async () => {
    throw new Error('私有状态不能调用公开授权')
  })
  const { actor } = await fixture.login()
  const states = ['pending', 'rejected', 'reviewUnavailable', 'takenDown'] as const
  for (const state of states) {
    fixture.seed(state, actor.userId, {
      ...content,
      state,
      topics: [{ name: '作者候选话题', privateApproval: true }, { topicId: allowedTopic.topicId }],
      revision: 2,
      reviewFailure: { code: 'CONTENT_REJECTED', issues: [
        { field: 'imageIds', index: 1, reason: state === 'rejected' ? 'rejected' : 'SDK private error' },
        { field: 'imageIds', index: 20, reason: 'rejected' },
        { field: 'objectKey', reason: 'private-object-key' },
      ] },
    })
    const post = await fixture.authorReads.myPost({ postId: state }, actor)
    assert.equal(post.state, state)
    if (post.state === 'takenDown') {
      assert.deepEqual(post, { postId: state, title: `帖子 ${state}`, submittedAtMs: initialTime - 1, revision: 2, state })
      continue
    }
    assert.deepEqual(post.imageIds, content.imageIds)
    assert.deepEqual(post.attachment, attachment)
    assert.deepEqual(post.topics, [{ name: '作者候选话题' }, { topicId: allowedTopic.topicId }])
    if (post.state === 'pending') {
      assert.equal('issues' in post, false)
    }
    else {
      assert.deepEqual(post.issues, [{ field: 'imageIds', index: 1, reason: state === 'rejected' ? 'rejected' : 'unavailable' }])
    }
  }
  const byState = new Map((await fixture.authorReads.mine({}, actor)).items.map(post => [post.state, post]))
  assert.equal(byState.get('pending')?.state, 'pending')
  assert.equal('imageCount' in byState.get('takenDown')!, false)
  const draftId = 'taken-down-draft'
  const postId = communityDraftPostId(actor.userId, draftId)
  fixture.seed(postId, actor.userId, { state: 'takenDown', revision: 3, publishedAtMs: initialTime })
  assert.deepEqual(await fixture.authorReads.draftStatus({ draftId }, actor), {
    post: { postId, revision: 3, state: 'takenDown', submittedAtMs: initialTime - 1 },
  })
})

test('公开授权等待期间下架或删除时，以最新作者读取结果为准', async () => {
  const fixture = authorFixture(async ({ postId, ownerId }) => {
    fixture.seed(postId, ownerId, { state: postId === 'hide' ? 'takenDown' : 'deleted', revision: 2 })
    return { imageIds: ['cover'] }
  })
  const { actor } = await fixture.login()
  for (const postId of ['hide', 'delete']) {
    fixture.seed(postId, actor.userId, { state: 'published', publishedAtMs: initialTime, imageIds: ['cover'] })
  }
  const page = await fixture.authorReads.mine({}, actor)
  assert.deepEqual(page.items, [{ postId: 'hide', title: '帖子 hide', submittedAtMs: initialTime - 1, revision: 2, state: 'takenDown' }])
  await assert.rejects(fixture.authorReads.myPost({ postId: 'delete' }, actor), { code: 'NOT_FOUND' })
})
