import type { CloudFailureV1, CloudResponseV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 与身份和社区契约使用同一运行器，支持组合验收。
import { test } from 'node:test'
import { createCloudbaseBusinessHandler } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { createCloudbaseCommunityStore } from '../../server/adapters/cloudbase/business/community-store.ts'
import { topicIdFor } from '../../server/modules/community-topics/index.ts'
import { appId, cloudbaseFixture, contextA, contextB, environmentId, initialTime, secret } from './cloudbase-fixture.ts'

const environment = {
  PRECISION_WX_APPID: appId,
  CLOUDBASE_ENV: environmentId,
  IDENTITY_HASH_KEY: Buffer.alloc(32, 1).toString('base64url'),
  CURSOR_SIGNING_KEY: Buffer.alloc(32, 3).toString('base64url'),
  WX_APP_SECRET: secret,
}
const open = { v: 1, op: 'identity.open', input: {} } as const
const list = { v: 1, op: 'community.list', input: {} } as const
const draft = { draftId: 'draft-one', category: 'networkExperience', title: ' 网络体验 ', body: ' 文字正文 ', imageIds: [], topics: [] } as const
const stableToken = 'private-stable-token'

function fixture(env: NodeJS.ProcessEnv = environment) {
  const sdk = cloudbaseFixture()
  const checks: Record<string, unknown>[] = []
  let refreshes = 0
  let review: (body: Record<string, unknown>) => Promise<unknown> | unknown = () => ({ errcode: 0, result: { suggest: 'pass' } })
  const fetch: typeof globalThis.fetch = async (input, options) => {
    assert.equal(sdk.inTransaction(), false)
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.weixin.qq.com')
    assert.equal(options?.method, 'POST')
    assert.equal(options?.redirect, 'error')
    assert.ok(options?.signal instanceof AbortSignal)
    const body = JSON.parse(String(options.body))
    if (url.pathname === '/cgi-bin/stable_token') {
      assert.equal(url.search, '')
      assert.deepEqual(body, { grant_type: 'client_credential', appid: appId, secret, force_refresh: false })
      refreshes++
      return Response.json({ access_token: stableToken, expires_in: 7200 })
    }
    assert.equal(url.pathname, '/wxa/msg_sec_check')
    assert.deepEqual([...url.searchParams], [['access_token', stableToken]])
    checks.push(body)
    return Response.json(await review(body))
  }
  const handler = createCloudbaseBusinessHandler(sdk.cloud, env, { now: sdk.now, fetch })
  return {
    sdk,
    handler,
    checks,
    fetch,
    get refreshes() { return refreshes },
    setReview(value: typeof review) { review = value },
  }
}

async function data<T>(response: Promise<CloudResponseV1<T>>): Promise<T> {
  const result = await response
  assert.ok(result.ok, JSON.stringify(result))
  return result.data
}

async function failure(response: Promise<CloudResponseV1<unknown>>, code: CloudFailureV1['error']['code'], retryable = false) {
  const result = await response
  assert.ok(!result.ok, JSON.stringify(result))
  assert.equal(result.error.code, code)
  assert.equal(result.error.retryable, retryable)
  return result.error
}

test('云事件入口装配真实社区领域，微信审核按请求采用可信 OpenID', async () => {
  const f = fixture()
  const { sdk, handler, checks } = f
  assert.deepEqual(await data(handler(list)), { items: [], asOfMs: initialTime, nextCursor: null })
  const author = await data(handler(open))
  sdk.setContext(contextB)
  const reader = await data(handler(open))
  sdk.setContext(contextA)
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken: author.sessionToken, mutation: sdk.mutation('submit') } as const
  const first = handler({ ...submit, OPENID: 'forged-openid' })
  sdk.setContext(contextB)
  const other = handler({ ...submit, input: { ...draft, draftId: 'other-draft' }, sessionToken: reader.sessionToken })
  const [published, otherPublished] = await Promise.all([data(first), data(other)])
  const { postId } = published
  assert.notEqual(postId, otherPublished.postId)
  for (const { OPENID } of [contextA, contextB]) {
    assert.deepEqual(checks.filter(body => body.openid === OPENID), [
      { version: 2, scene: 3, openid: OPENID, content: '网络体验' },
      { version: 2, scene: 3, openid: OPENID, content: '文字正文' },
    ])
  }
  assert.equal(f.refreshes, 1)
  const reply = { v: 1, op: 'community.createReply', input: { postId, body: ' 回复内容 ' }, sessionToken: reader.sessionToken, mutation: sdk.mutation('reply') } as const
  const created = await data(handler(reply))
  assert.deepEqual(await data(handler(reply)), created)
  assert.equal(created.replyCount, 1)
  assert.deepEqual(checks.at(-1), { version: 2, scene: 2, openid: contextB.OPENID, content: '回复内容' })
  const post = { v: 1, op: 'community.post', input: { postId } } as const
  const replies = { v: 1, op: 'community.replies', input: { postId } } as const
  const deletePost = { v: 1, op: 'community.deletePost', input: { postId, expectedRevision: 1 }, sessionToken: reader.sessionToken, mutation: sdk.mutation('delete-post') } as const
  await failure(handler(deletePost), 'NOT_FOUND')
  const { replyId } = created.reply
  const deleteReply = { v: 1, op: 'community.deleteReply', input: { replyId }, sessionToken: reader.sessionToken, mutation: sdk.mutation('delete-reply') } as const
  assert.deepEqual(await data(handler(deleteReply)), { removed: true })
  assert.deepEqual((await data(handler(replies))).items, [])
  assert.equal((await data(handler(post))).replyCount, 0)
  sdk.setContext(contextA)
  assert.deepEqual(await data(handler(submit)), published)
  assert.deepEqual(await data(handler({ ...deletePost, sessionToken: author.sessionToken })), { removed: true })
  await failure(handler(post), 'NOT_FOUND')
  await failure(handler(replies), 'NOT_FOUND')
  const publicResponse = await handler(list)
  const saved = JSON.stringify([[...sdk.records], publicResponse, published, created])
  for (const value of [secret, stableToken, contextA.OPENID, contextB.OPENID, 'forged-openid', author.sessionToken, 'OPENID', '_openid', 'access_token']) {
    assert.ok(!saved.includes(value))
  }
  assert.equal(checks.length, 5)
  assert.equal(sdk.scopes.init, 1)
  assert.equal(sdk.scopes.database, 1)
})

test('作者入口的公开内容核验绑定当前版本，核验期间修订时丢弃结果', async () => {
  const { sdk, handler } = fixture()
  const { sessionToken } = await data(handler(open))
  const { postId } = await data(handler({ v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: sdk.mutation('author-verification') }))
  const key = `posts/${postId}`
  const published = sdk.records.get(key)
  assert.ok(published)
  const topic = { topicId: topicIdFor('校园网'), name: '校园网' }
  const raw = { ...published, topics: [topic], imageIds: ['original-only', 'approved', 'private/raw.jpg'] }
  sdk.records.set(key, raw)
  const request = { v: 1, op: 'community.myPost', input: { postId }, sessionToken } as const
  const defaultDetail = await data(handler(request))
  assert.ok(defaultDetail.state === 'published')
  assert.deepEqual(defaultDetail.imageIds, [])
  assert.deepEqual(defaultDetail.topics, [])

  let replace = false
  const verifiedHandler = createCloudbaseBusinessHandler(sdk.cloud, environment, {
    now: sdk.now,
    async verifyPublishedContent(candidate) {
      assert.deepEqual(candidate, {
        postId,
        ownerId: published.ownerId,
        revision: 1,
        imageIds: ['original-only', 'approved'],
        topicIds: [topic.topicId],
        hasAttachment: false,
      })
      if (replace) {
        sdk.records.set(key, { ...raw, revision: 2, imageIds: ['new-revision-only'] })
      }
      return { imageIds: ['approved', 'unrelated'], topicIds: [topic.topicId] }
    },
  })
  const verified = await data(verifiedHandler(request))
  assert.ok(verified.state === 'published')
  assert.deepEqual(verified.imageIds, ['approved'])
  assert.deepEqual(verified.topics, [topic])
  replace = true
  await failure(verifiedHandler(request), 'UNAVAILABLE', true)
})

test('回复、计数与回执原子提交，只在已知冲突后重跑事务且审核不重跑', async () => {
  const { sdk, handler, checks } = fixture()
  const { sessionToken } = await data(handler(open))
  const { postId } = await data(handler({ v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: sdk.mutation('post') }))
  const post = { v: 1, op: 'community.post', input: { postId } } as const
  const reply = { v: 1, op: 'community.createReply', input: { postId, body: '回复内容' }, sessionToken, mutation: sdk.mutation('reply') } as const

  const beforeReply = [...sdk.records]
  sdk.hooks.operation = ({ collection, operation }) => {
    if (collection === 'mutation_receipts' && operation === 'add') {
      throw Object.assign(new Error('private rejected write'), { code: 'PERMISSION_DENIED' })
    }
  }
  await failure(handler(reply), 'UNAVAILABLE', true)
  assert.deepEqual([...sdk.records], beforeReply)
  sdk.hooks.operation = undefined

  let conflict = true
  sdk.hooks.beforeCommit = (written) => {
    if (conflict && written.some(key => key.startsWith('replies/'))) {
      conflict = false
      assert.equal(written.length, 3)
      throw Object.assign(new Error('private transaction conflict'), { code: 'DATABASE_TRANSACTION_CONFLICT' })
    }
  }
  const start = sdk.scopes.transactions
  const committed = await data(handler(reply))
  assert.equal(sdk.scopes.transactions - start, 3)
  assert.equal(committed.replyCount, 1)
  assert.equal(checks.length, 4)
  assert.deepEqual(await data(handler(reply)), committed)
  await failure(handler({ ...reply, input: { ...reply.input, body: '不同正文' } }), 'CONFLICT')
  assert.equal(checks.length, 4)
  assert.equal(sdk.scopes.rollbacks, 3)

  let uncertain = 0
  sdk.hooks.beforeCommit = (written) => {
    if (written.some(key => key.startsWith('replies/'))) {
      uncertain++
      throw Object.assign(new Error('private commit result unknown'), { errCode: -501001 })
    }
  }
  await failure(handler({ ...reply, mutation: sdk.mutation('uncertain') }), 'UNAVAILABLE', true)
  assert.equal(uncertain, 1)
  assert.equal((await data(handler(post))).replyCount, 1)
})

test('重审通过时整文档替换移除旧的审核问题', async () => {
  const f = fixture()
  const { sdk, handler, checks } = f
  const { sessionToken } = await data(handler(open))
  f.setReview(({ content }) => ({ errcode: 0, result: { suggest: content === '文字正文' ? 'risky' : 'pass' } }))
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: sdk.mutation('rejected') } as const
  assert.deepEqual((await failure(handler(submit), 'CONTENT_REJECTED')).issues, [{ field: 'body', reason: 'rejected' }])
  const rejected = [...sdk.records].find(([key]) => key.startsWith('posts/'))?.[1]
  assert.equal(rejected?.state, 'rejected')
  assert.ok(rejected.reviewFailure)
  assert.equal((await data(handler(list))).items.length, 0)

  f.setReview(() => ({ errcode: 0, result: { suggest: 'pass' } }))
  const { postId, revision } = await data(handler({
    ...submit,
    input: { ...draft, postId: rejected._id, expectedRevision: 1 },
    mutation: sdk.mutation('resubmit'),
  }))
  assert.equal(revision, 2)
  assert.equal(checks.length, 4)
  const published = sdk.records.get(`posts/${postId}`)
  assert.equal(published?.state, 'published')
  assert.equal(Object.hasOwn(published, 'reviewFailure'), false)
})

function seedPost(id: string, time = initialTime, category = draft.category, state = 'published') {
  return { _id: id, publishedAtMs: time, submittedAtMs: time, category, state, replyCount: 0, revision: 1, ownerId: 'hashed-user', nickname: '测速用户', title: '标题', body: '正文' }
}

test('业务入口将下架联动交给原事务，按案件调用图片授权端口', async () => {
  const sdk = cloudbaseFixture()
  const postId = 'image-post'
  const topicWorkId = 'topic-cleanup'
  sdk.records.set(`posts/${postId}`, { ...seedPost(postId), imageIds: ['denied', 'allowed'] })
  const handler = createCloudbaseBusinessHandler(sdk.cloud, environment, {
    now: sdk.now,
    moderation: {
      async stageRelatedEffects(transaction, removal) {
        assert.equal(sdk.inTransaction(), true)
        assert.equal(removal.targetId, postId)
        await transaction.collection('work_items').add({ data: { _id: topicWorkId, targetRevision: removal.targetRevision } })
      },
      async readEvidenceImageIds(context, evidence) {
        assert.equal(sdk.inTransaction(), false)
        assert.equal(context.openId, contextA.OPENID)
        assert.equal(evidence.postId, postId)
        assert.equal(evidence.targetRevision, 1)
        assert.deepEqual(evidence.imageIds, ['denied', 'allowed'])
        return ['allowed', 'unrelated']
      },
    },
  })
  const { sessionToken } = await data(handler(open))
  const user = [...sdk.records].find(([key]) => key.startsWith('users/'))?.[1]
  assert.ok(user)
  sdk.records.set(`maintainers/${user._id}`, { _id: user._id, enabled: true })
  const { reportId } = await data(handler({
    v: 1,
    op: 'community.report',
    input: { targetType: 'post', targetId: postId, reason: 'other' },
    sessionToken,
    mutation: sdk.mutation('report'),
  }))
  const detail = await data(handler({ v: 1, op: 'moderation.report', input: { reportId }, sessionToken }))
  assert.deepEqual(detail.imageIds, ['allowed'])

  const action = {
    v: 1,
    op: 'moderation.takeDown',
    input: { reportId, expectedTargetRevision: 1 },
    sessionToken,
    mutation: sdk.mutation('take-down'),
  } as const
  const before = [...sdk.records]
  sdk.hooks.operation = ({ collection, operation }) => {
    if (collection === 'mutation_receipts' && operation === 'add') {
      throw new Error('receipt unavailable')
    }
  }
  await failure(handler(action), 'UNAVAILABLE', true)
  assert.deepEqual([...sdk.records], before)
  sdk.hooks.operation = undefined
  assert.equal((await data(handler(action))).outcome, 'takenDown')
  assert.deepEqual(sdk.records.get(`work_items/${topicWorkId}`), { _id: topicWorkId, targetRevision: 1 })
})

test('投影候选以时间和主键严格翻页，点读以当前状态判定可见性', async () => {
  const { sdk, handler } = fixture()
  const store = createCloudbaseCommunityStore(() => sdk.database)
  for (let index = 0; index < 256; index++) {
    const id = `post-${String(index).padStart(3, '0')}`
    sdk.records.set(`posts/${id}`, seedPost(id))
  }
  sdk.records.set('posts/future', seedPost('future', initialTime + 1))
  sdk.records.set('posts/private', seedPost('private', initialTime, draft.category, 'takenDown'))
  sdk.records.set('posts/other-category', { ...seedPost('other-category'), category: 'broadbandPlan' })
  const candidates = await store.scanPosts({ category: draft.category, asOfMs: initialTime, limit: 250, after: null })
  assert.equal(candidates.tuples.length, 250)
  assert.equal(candidates.hasMore, true)
  assert.deepEqual(candidates.tuples[0], [initialTime, 'post-255'])
  assert.deepEqual(candidates.tuples.at(-1), [initialTime, 'post-006'])
  assert.deepEqual(sdk.queries.map(query => query.limit), [100, 100, 51])
  for (const { order, projection } of sdk.queries) {
    assert.deepEqual(order, [['publishedAtMs', 'desc'], ['_id', 'desc']])
    assert.deepEqual(projection, { _id: true, publishedAtMs: true })
  }

  const query = { ...list, input: { category: draft.category, limit: 1 } }
  const first = await data(handler(query))
  assert.equal(first.items[0]?.postId, 'post-255')
  assert.ok(first.nextCursor)
  sdk.advance(2)
  sdk.hooks.projected = (collection) => {
    if (collection === 'posts') {
      sdk.records.set('posts/post-254', seedPost('post-254', initialTime, draft.category, 'deleted'))
    }
  }
  const next = await data(handler({ ...query, input: { ...query.input, cursor: first.nextCursor } }))
  assert.equal(next.asOfMs, initialTime)
  assert.equal(next.items[0]?.postId, 'post-253')

  const replyRecord = { postId: 'post-255', ownerId: 'hashed-user', nickname: '测速用户', body: '回复', publishedAtMs: initialTime, state: 'published' }
  for (const [id, fields] of [['a', {}], ['b', {}], ['c', {}], ['d', { postId: 'post-254' }], ['e', { state: 'takenDown' }]] as const) {
    sdk.records.set(`replies/${id}`, { _id: id, ...replyRecord, ...fields })
  }
  const replies = { v: 1, op: 'community.replies', input: { postId: 'post-255', limit: 1 } } as const
  const firstReply = await data(handler(replies))
  assert.equal(firstReply.items[0]?.replyId, 'a')
  assert.ok(firstReply.nextCursor)
  const secondReply = await data(handler({ ...replies, input: { ...replies.input, cursor: firstReply.nextCursor } }))
  assert.equal(secondReply.items[0]?.replyId, 'b')
  assert.deepEqual(sdk.queries.at(-1)?.order, [['publishedAtMs', 'asc'], ['_id', 'asc']])

  sdk.hooks.projected = (collection) => {
    if (collection === 'replies') {
      sdk.records.set('posts/post-255', seedPost('post-255', initialTime, draft.category, 'deleted'))
    }
  }
  await failure(handler(replies), 'NOT_FOUND')
})

test('审核配置缺失时读仍可用，真实缺失与权限、索引及数据异常分别处理', async () => {
  const { WX_APP_SECRET: _secret, CURSOR_SIGNING_KEY: _key, ...readEnvironment } = environment
  const f = fixture(readEnvironment)
  const { sdk, handler, checks } = f
  sdk.records.set('posts/post-001', seedPost('post-001'))
  sdk.records.set('posts/post-002', seedPost('post-002'))
  const first = await data(handler({ ...list, input: { limit: 1 } }))
  assert.equal(first.items[0]?.postId, 'post-002')
  assert.ok(first.nextCursor)
  const cold = createCloudbaseBusinessHandler(sdk.cloud, readEnvironment, { now: sdk.now, fetch: f.fetch })
  assert.equal((await data(cold({ ...list, input: { cursor: first.nextCursor } }))).items[0]?.postId, 'post-001')

  const { sessionToken } = await data(handler(open))
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: sdk.mutation('unavailable') } as const
  assert.deepEqual((await failure(handler(submit), 'REVIEW_UNAVAILABLE', true)).issues, [
    { field: 'title', reason: 'unavailable' },
    { field: 'body', reason: 'unavailable' },
  ])
  assert.equal(checks.length, 0)
  assert.equal(f.refreshes, 0)
  assert.equal((await data(handler(list))).items.length, 2)

  const absent = { v: 1, op: 'community.post', input: { postId: 'absent' } } as const
  await failure(handler(absent), 'NOT_FOUND')
  sdk.hooks.operation = ({ collection, operation }) => {
    if (collection === 'posts' && operation === 'get') {
      throw Object.assign(new Error('document does not exist (actually collection missing)'), { errCode: -502005 })
    }
  }
  await failure(handler(absent), 'UNAVAILABLE', true)
  sdk.hooks.operation = undefined
  sdk.records.set('posts/absent', { _id: 'wrong' })
  await failure(handler(absent), 'UNAVAILABLE', true)
  sdk.hooks.projected = () => {
    throw Object.assign(new Error('private query'), { code: 'INDEX_MISSING' })
  }
  await failure(handler(list), 'UNAVAILABLE', true)
})
