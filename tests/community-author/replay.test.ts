import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 服务端契约用例由 Node 原生测试运行器统一执行。
import { test } from 'node:test'
import { communityDraftPostId } from '../../server/modules/community/index.ts'
import { accountB, authorFixture } from './fixture.ts'

const draft = {
  draftId: 'stable-draft',
  category: 'networkExperience',
  title: '第一次提交',
  body: '正文',
  imageIds: [],
  topics: [],
}

test('查询审核失败的已提交版本，并用同一草稿键修改原帖', async () => {
  const fixture = authorFixture()
  const { actor } = await fixture.login()
  const { community, authorReads, verdict, mutation, now, advance, reviewCalls } = fixture
  const ownerDraft = { draftId: draft.draftId }
  assert.deepEqual(await authorReads.draftStatus(ownerDraft, actor), { post: null })

  verdict.title = 'rejected'
  const first = mutation('first-confirmation')
  const firstSubmittedAtMs = now()
  const postId = communityDraftPostId(actor.userId, draft.draftId)
  await assert.rejects(community.submitPost(draft, actor, first), { code: 'CONTENT_REJECTED' })
  assert.deepEqual(await authorReads.draftStatus(ownerDraft, actor), {
    post: { postId, revision: 1, state: 'rejected', submittedAtMs: firstSubmittedAtMs },
  })
  const failed = await authorReads.myPost({ postId }, actor)
  assert.equal(failed.state, 'rejected')
  assert.deepEqual(failed.issues, [{ field: 'title', reason: 'rejected' }])
  await assert.rejects(community.submitPost(draft, actor, first), { code: 'CONTENT_REJECTED' })
  assert.equal(reviewCalls.length, 2)

  const { actor: another } = await fixture.login(accountB)
  await assert.rejects(community.submitPost({ ...draft, postId, expectedRevision: 1 }, another, mutation('other')), { code: 'NOT_FOUND' })
  verdict.title = 'unavailable'
  advance(10)
  const retry = { ...draft, postId, expectedRevision: 1, title: '改过的标题' }
  await assert.rejects(community.submitPost(retry, actor, mutation('edit-confirmation')), { code: 'REVIEW_UNAVAILABLE' })
  const unavailable = (await authorReads.draftStatus(ownerDraft, actor)).post
  assert.ok(unavailable && unavailable.state === 'reviewUnavailable')
  assert.equal(unavailable.revision, 2)
  await assert.rejects(community.submitPost(retry, actor, mutation('stale-revision')), { code: 'CONFLICT' })

  verdict.title = 'pass'
  advance(10)
  const published = await community.submitPost({ ...retry, expectedRevision: unavailable.revision }, actor, mutation('retry-confirmation'))
  assert.deepEqual(published, { postId, revision: 3, state: 'published', submittedAtMs: now(), publishedAtMs: now() })
  assert.deepEqual(await authorReads.draftStatus(ownerDraft, actor), { post: published })
  assert.deepEqual(await community.submitPost(draft, actor, first), published)
  assert.deepEqual((await authorReads.mine({}, actor)).items.map(item => item.postId), [postId])
  assert.equal((await authorReads.myPost({ postId }, actor)).title, retry.title)

  await community.deletePost({ postId, expectedRevision: published.revision }, actor, mutation('delete'))
  assert.deepEqual(await authorReads.draftStatus(ownerDraft, actor), { post: null })
  await assert.rejects(authorReads.myPost({ postId }, actor), { code: 'NOT_FOUND' })
  assert.deepEqual((await authorReads.mine({}, actor)).items, [])
})

test('超时后先查作者草稿键，未提交时沿用请求，已提交时识别同一帖子', async () => {
  const fixture = authorFixture()
  const { actor } = await fixture.login()
  const { community, authorReads, mutation, now, reviewCalls } = fixture
  const ownerDraft = { draftId: draft.draftId }
  const request = mutation('network-timeout')
  const postId = communityDraftPostId(actor.userId, draft.draftId)

  assert.deepEqual(await authorReads.draftStatus(ownerDraft, actor), { post: null })
  await community.submitPost(draft, actor, request)
  const status = await authorReads.draftStatus(ownerDraft, actor)
  assert.deepEqual(status, { post: { postId, revision: 1, state: 'published', submittedAtMs: now(), publishedAtMs: now() } })
  assert.deepEqual(await community.submitPost(draft, actor, request), status.post)
  await assert.rejects(community.submitPost({ ...draft, title: '换了载荷' }, actor, request), { code: 'CONFLICT' })
  assert.equal(reviewCalls.length, 2)
  assert.deepEqual((await authorReads.mine({}, actor)).items.map(item => item.postId), [postId])
})
