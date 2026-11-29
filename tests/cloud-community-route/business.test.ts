import type { CommunityPort } from '../../server/adapters/cloudbase/business/index.ts'
import type { CommunityDependencies } from '../../server/modules/community/index.ts'
import type { CommunityRequestV1 } from '../../shared/cloud/community.ts'
import type { CloudFailureV1, CloudResponseV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与身份和社区契约测试共用 Node 内置运行器，便于一起执行。
import { test } from 'node:test'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { MediaError } from '../../server/modules/community-media/index.ts'
import { CommunityError } from '../../server/modules/community/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { createMemoryIdentityStore } from '../../server/modules/identity/memory.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { dayMs, initialTime, fixture as memoryCommunity } from '../community-text/fixture.ts'

const appId = 'test-app'
const environmentId = 'test-env'
const clientContext = { APPID: appId, ENV: environmentId, SOURCE: 'wx_client', OPENID: 'private-open-id-a' }
const open = { v: 1, op: 'identity.open', input: {} } as const
const list = { v: 1, op: 'community.list', input: {} } as const
const draft = {
  draftId: 'draft-1',
  category: 'networkExperience',
  title: '  网络体验 ',
  body: '  本地文字正文 ',
  imageIds: [],
  topics: [],
} as const

function fixture(options: {
  reviewText?: CommunityDependencies['reviewText']
  wrapPort?: (port: CommunityPort) => CommunityPort
  installed?: boolean
} = {}) {
  let context: unknown = clientContext
  let time = initialTime
  const now = () => time
  const memory = memoryCommunity({ reviewText: options.reviewText })
  const identity = createIdentityService({ store: createMemoryIdentityStore(), identityHashKey: new Uint8Array(32).fill(67), now })
  const identityCalls: string[] = []
  const handler = createBusinessHandler({
    appId,
    environmentId,
    readWechatContext: () => context,
    identity: {
      ...identity,
      authenticate(verifiedContext, credential) {
        identityCalls.push(verifiedContext.openId ?? '')
        return identity.authenticate(verifiedContext, credential)
      },
    },
    community: options.installed === false ? undefined : options.wrapPort?.(memory.service) ?? memory.service,
    now,
  })
  return {
    ...memory,
    handler,
    identity,
    identityCalls,
    setContext: (value: unknown) => { context = value },
    advance(ms: number) {
      time += ms
      memory.advance(ms)
    },
  }
}

async function data<T>(response: Promise<CloudResponseV1<T>>): Promise<T> {
  const result = await response
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(Object.keys(result).sort(), ['data', 'ok', 'requestId', 'serverTimeMs'])
  assert.match(result.requestId, /^[0-9a-f-]{36}$/)
  return result.data
}

async function failure(response: Promise<CloudResponseV1<unknown>>, error: CloudFailureV1['error']) {
  const result = await response
  assert.ok(!result.ok, JSON.stringify(result))
  assert.deepEqual(Object.keys(result).sort(), ['error', 'ok', 'requestId', 'serverTimeMs'])
  assert.match(result.requestId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(result.error, error)
}

const authRequired = { code: 'AUTH_REQUIRED', retryable: false } as const
const notFound = { code: 'NOT_FOUND', retryable: false } as const
const unavailable = { code: 'UNAVAILABLE', retryable: true } as const

function badRequest(field: string, reason: string): CloudFailureV1['error'] {
  return { code: 'BAD_REQUEST', retryable: false, issues: [{ field, reason }] }
}

test('真实领域服务通过微信 V1 完成七个操作，公开响应裁剪额外字段', async () => {
  const privateFields = { ownerId: 'private-owner', OPENID: 'private-open-id', sessionToken: 'private-token', receipt: { payloadDigest: 'private-digest' }, query: { limit: 500 } }
  const { handler, identity, mutation, setContext, advance, reviewCalls, snapshot } = fixture({
    wrapPort: port => ({
      ...port,
      async list(...args) {
        const page = await port.list(...args)
        return { ...page, ...privateFields, items: page.items.map(item => ({ ...item, ...privateFields })) }
      },
      async post(...args) {
        return { ...await port.post(...args), ...privateFields }
      },
      async replies(...args) {
        const page = await port.replies(...args)
        return { ...page, ...privateFields, items: page.items.map(item => ({ ...item, ...privateFields })) }
      },
      async submitPost(input, actor, key) {
        assert.deepEqual(Object.keys(actor).sort(), ['nickname', 'userId'])
        assert.deepEqual(Object.keys(key).sort(), ['requestId', 'startedAtMs'])
        return { ...await port.submitPost(input, actor, key), ...privateFields }
      },
      async createReply(...args) {
        const created = await port.createReply(...args)
        return { ...created, ...privateFields, reply: { ...created.reply, ...privateFields } }
      },
      async deleteReply(...args) {
        return { ...await port.deleteReply(...args), ...privateFields }
      },
      async deletePost(...args) {
        return { ...await port.deletePost(...args), ...privateFields }
      },
    }),
  })
  const author = await data(handler(open))
  const authorIdentity = await identity.authenticate({ appId, environmentId, openId: clientContext.OPENID }, author.sessionToken)
  assert.ok(authorIdentity.ok)
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken: author.sessionToken, mutation: mutation('client-submit') } satisfies CommunityRequestV1<'community.submitPost'>
  const published = await handler({ ...submit, OPENID: 'forged-open-id' })
  const submission = await data(handler(submit))
  assert.ok(published.ok)
  assert.deepEqual(published.data, submission)
  assert.notEqual(published.requestId, submit.mutation.requestId)
  assert.equal(published.serverTimeMs, initialTime)
  const { postId, revision } = submission
  assert.deepEqual(submission, { postId, revision: 1, state: 'published', submittedAtMs: initialTime, publishedAtMs: initialTime })
  assert.equal(snapshot().posts.get(postId)?.ownerId, authorIdentity.data.userId)
  assert.deepEqual(reviewCalls, ['postTitle', 'postBody'])
  await failure(handler({ ...submit, input: { ...draft, title: '更改标题' } }), { code: 'CONFLICT', retryable: false })

  const summary = {
    postId,
    category: draft.category,
    title: '网络体验',
    excerpt: '本地文字正文',
    nickname: author.nickname,
    publishedAtMs: initialTime,
    replyCount: 0,
    topics: [],
    moreTopics: false,
    imageCount: 0,
  }
  assert.deepEqual(await data(handler(list)), { items: [summary], asOfMs: initialTime, nextCursor: null })
  assert.deepEqual((await data(handler({ ...list, sessionToken: author.sessionToken }))).items, [{ ...summary, mine: true }])
  const post = { v: 1, op: 'community.post', input: { postId } } as const
  assert.deepEqual(await data(handler(post)), { ...summary, body: '本地文字正文', imageIds: [], revision })
  assert.equal((await data(handler({ ...post, sessionToken: author.sessionToken }))).mine, true)
  advance(5)
  const otherPost = await data(handler({ ...submit, input: { ...draft, draftId: 'draft-2', category: 'broadbandPlan' }, mutation: mutation('other-post') }))
  const firstPage = await data(handler({ ...list, input: { limit: 1 } }))
  assert.equal(firstPage.items[0]?.postId, otherPost.postId)
  assert.equal(firstPage.asOfMs, initialTime + 5)
  assert.ok(firstPage.nextCursor)
  advance(6)
  assert.deepEqual(await data(handler({ ...list, input: { limit: 1, cursor: firstPage.nextCursor } })), { items: [summary], asOfMs: initialTime + 5, nextCursor: null })
  assert.deepEqual((await data(handler({ ...list, input: { category: draft.category } }))).items, [summary])

  setContext({ ...clientContext, OPENID: 'private-open-id-b' })
  const reader = await data(handler(open))
  const reply = { v: 1, op: 'community.createReply', input: { postId, body: '  回复正文  ' }, sessionToken: reader.sessionToken, mutation: mutation('reply') } as const
  const created = await data(handler(reply))
  const { replyId } = created.reply
  const replyItem = { replyId, body: '回复正文', nickname: reader.nickname, publishedAtMs: initialTime + 11 }
  assert.deepEqual(created, { reply: { ...replyItem, mine: true }, replyCount: 1 })
  assert.deepEqual(await data(handler(reply)), created)
  const replies = { v: 1, op: 'community.replies', input: { postId } } as const
  assert.deepEqual(await data(handler(replies)), { items: [replyItem], asOfMs: initialTime + 11, nextCursor: null })
  assert.deepEqual((await data(handler({ ...replies, sessionToken: reader.sessionToken }))).items, [{ ...replyItem, mine: true }])

  const deletePost = { v: 1, op: 'community.deletePost', input: { postId, expectedRevision: revision }, sessionToken: author.sessionToken, mutation: mutation('delete-post') } as const
  await failure(handler({ ...deletePost, sessionToken: reader.sessionToken }), notFound)
  const deleteReply = { v: 1, op: 'community.deleteReply', input: { replyId }, sessionToken: reader.sessionToken, mutation: mutation('delete-reply') } as const
  setContext(clientContext)
  await failure(handler({ ...deleteReply, sessionToken: author.sessionToken }), notFound)
  setContext({ ...clientContext, OPENID: 'private-open-id-b' })
  assert.deepEqual(await data(handler(deleteReply)), { removed: true })
  assert.deepEqual(await data(handler(deleteReply)), { removed: true })
  assert.equal((await data(handler(post))).replyCount, 0)
  assert.deepEqual((await data(handler(replies))).items, [])
  const secondReply = await data(handler({ ...reply, mutation: mutation('another-reply') }))
  assert.equal(secondReply.replyCount, 1)

  setContext(clientContext)
  await failure(handler({ ...deletePost, input: { postId, expectedRevision: 2 } }), { code: 'CONFLICT', retryable: false })
  assert.deepEqual(await data(handler(deletePost)), { removed: true })
  assert.deepEqual(await data(handler(deletePost)), { removed: true })
  await failure(handler(post), notFound)
  await failure(handler(replies), notFound)
  assert.equal((await data(handler(list))).items.length, 1)
})

test('读操作以游客身份处理无效会话，写入使用宿主身份和同账号会话', async () => {
  const { handler, mutation, setContext, advance, identityCalls } = fixture()
  assert.deepEqual((await data(handler(list))).items, [])
  assert.deepEqual(identityCalls, [])
  const login = await data(handler(open))
  const sessionToken = login.sessionToken
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: mutation('submit') } as const
  const { postId } = await data(handler(submit))
  const read = { v: 1, op: 'community.post', input: { postId }, sessionToken } as const
  const remove = { v: 1, op: 'community.deletePost', input: { postId, expectedRevision: 1 }, sessionToken, mutation: mutation('remove') } as const
  assert.equal((await data(handler(read))).mine, true)
  for (const token of [undefined, 'bad-token', '0'.repeat(64)]) {
    assert.equal(Object.hasOwn(await data(handler({ ...read, sessionToken: token ?? '' })), 'mine'), false)
    const { sessionToken: _token, ...unauthenticated } = remove
    await failure(handler(token === undefined ? unauthenticated : { ...remove, sessionToken: token }), authRequired)
  }

  for (const OPENID of [undefined, 'private-open-id-b']) {
    setContext({ ...clientContext, OPENID })
    assert.equal(Object.hasOwn(await data(handler({ ...read, ...clientContext })), 'mine'), false)
    await failure(handler({ ...remove, ...clientContext }), authRequired)
  }
  setContext({ ...clientContext, SOURCE: 'wx_client,wx_cloud' })
  await failure(handler({
    get v() {
      return assert.fail('未验证的上下文不得读取请求')
    },
  }), { code: 'FORBIDDEN', retryable: false })
  await failure(handler({ ...read, ...clientContext }), { code: 'FORBIDDEN', retryable: false })
  await failure(handler({ ...remove, ...clientContext }), { code: 'FORBIDDEN', retryable: false })

  setContext(clientContext)
  const closedToken = (await data(handler(open))).sessionToken
  assert.deepEqual(await data(handler({ ...open, op: 'identity.close', sessionToken: closedToken })), { closed: true })
  assert.equal(Object.hasOwn(await data(handler({ ...read, sessionToken: closedToken })), 'mine'), false)
  await failure(handler({ ...remove, sessionToken: closedToken }), authRequired)
  advance(7 * dayMs)
  assert.equal(Object.hasOwn(await data(handler(read)), 'mine'), false)
  await failure(handler({ ...remove, mutation: mutation('expired-session') }), authRequired)
})

test('验证 V1 结构、各操作的业务字段及幂等时间，未装配服务明确失败', async () => {
  const { handler, mutation, reviewCalls } = fixture()
  const { sessionToken } = await data(handler(open))
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: mutation('invalid') } as const
  const { mutation: _mutation, ...withoutMutation } = submit
  for (const [request, error] of [
    [{ ...list, v: 2 }, { code: 'UNSUPPORTED_VERSION', retryable: false, issues: [{ field: 'v', reason: 'unsupported_version' }] }],
    [{ ...list, input: [] }, badRequest('input', 'expected_object')],
    [{ ...list, input: { [Symbol('private')]: true } }, badRequest('input', 'unknown_field')],
    [{ ...list, input: { after: ['private'] } }, badRequest('input', 'unknown_field')],
    [{ ...list, input: { limit: '1' } }, badRequest('limit', 'invalid')],
    [{ ...list, input: { cursor: 'tampered' } }, { code: 'CURSOR_INVALID', retryable: false }],
    [{ ...list, mutation: submit.mutation }, badRequest('mutation', 'unexpected_mutation')],
    [{ ...list, op: 'community.post', input: { postId: 1 } }, badRequest('postId', 'invalid')],
    [{ ...list, op: 'community.replies', input: { postId: ' ' } }, badRequest('postId', 'invalid')],
    [withoutMutation, badRequest('mutation', 'required')],
    [{ ...submit, mutation: { requestId: 'invalid', startedAtMs: Number.POSITIVE_INFINITY } }, badRequest('mutation', 'invalid_mutation')],
    [{ ...submit, mutation: { ...submit.mutation, private: 'secret' } }, badRequest('mutation', 'invalid_mutation')],
    [{ ...submit, mutation: { ...submit.mutation, startedAtMs: initialTime - 7 * dayMs } }, { code: 'REQUEST_EXPIRED', retryable: false }],
    [{ ...submit, input: { ...draft, ownerId: 'forged' } }, badRequest('input', 'unknown_field')],
    [{ ...submit, input: { ...draft, scoreReport: { secret: 'private' } } }, badRequest('scoreReport', 'unsupported')],
    [{ ...submit, input: { ...draft, scoreEvidence: true } }, badRequest('input', 'unknown_field')],
    [{ ...submit, input: { ...draft, imageIds: ['image'] } }, badRequest('imageIds', 'unsupported')],
    [{ ...submit, input: { ...draft, topics: [{ name: '话题' }] } }, badRequest('topics', 'unsupported')],
    [{ ...submit, input: { ...draft, title: '字'.repeat(41) } }, badRequest('title', 'length')],
    [{ ...submit, op: 'community.createReply', input: { postId: 'post', body: '' } }, badRequest('body', 'length')],
    [{ ...submit, op: 'community.deletePost', input: { postId: 'post', expectedRevision: 0 } }, badRequest('expectedRevision', 'invalid')],
    [{ ...submit, op: 'community.deleteReply', input: { replyId: [] } }, badRequest('replyId', 'invalid')],
  ] satisfies [unknown, CloudFailureV1['error']][]) {
    await failure(handler(request), error)
  }
  assert.deepEqual(reviewCalls, [])

  const unmounted = fixture({ installed: false })
  await failure(unmounted.handler(list), unavailable)
  await failure(unmounted.handler(submit), unavailable)
  await data(unmounted.handler(open))
  await failure(unmounted.handler({ ...submit, op: 'community.reserveImages', input: { draftId: draft.draftId, images: [] } }), unavailable)
  for (const op of ['community.draftStatus', 'community.mine', 'community.report', 'community.topicSearch', 'community.unknown']) {
    await failure(unmounted.handler({ ...list, op }), badRequest('op', 'unsupported_operation'))
  }
})

test('媒体端口响应仅投影契约字段并脱敏意外错误', async () => {
  const { identity, mutation } = fixture()
  const handler = createBusinessHandler({
    appId,
    environmentId,
    readWechatContext: () => clientContext,
    identity,
    now: () => initialTime,
    mediaForRequest: () => ({
      async reserveImages() {
        const slot = {
          localImageId: 'photo',
          imageId: 'image',
          expiresAtMs: initialTime + 10,
          uploaded: false as const,
          uploadUrl: 'https://bucket.example.test/',
          formFields: { policy: 'signed-policy', secretKey: 'private-cos-key' },
          ownerId: 'private-owner',
        }
        return { slots: [slot] }
      },
      async completeImage() {
        throw new MediaError('MEDIA_INVALID', [
          { field: 'images', reason: 'invalid-size', index: 0 },
          { field: 'images', reason: 'invalid-size', index: 9 },
          { field: 'images', reason: 'private-cos-error', index: 0 },
          { field: 'private-field', reason: 'unknown-field' },
        ])
      },
      async cancelImages() {
        throw Object.assign(new Error('private-sdk-error'), { code: 'MEDIA_INVALID' })
      },
      async issueImageGrant(sessionId) {
        assert.equal(sessionId, undefined)
        const image = { imageId: 'image', url: 'https://media.example.test/v1/community/image/image/full', key: 'private-object' }
        return { token: 'test-token', expiresAtMs: initialTime + 90_000, images: [image] }
      },
    }),
  })
  const { sessionToken } = await data(handler(open))
  const write = { v: 1, sessionToken, mutation: mutation('media') } as const
  assert.deepEqual(await data(handler({
    ...write,
    op: 'community.reserveImages',
    input: { draftId: 'draft', images: [{ localImageId: 'photo', sizeBytes: 256, mime: 'image/png' }] },
  })), {
    slots: [{
      localImageId: 'photo',
      imageId: 'image',
      expiresAtMs: initialTime + 10,
      uploaded: false,
      uploadUrl: 'https://bucket.example.test/',
      formFields: { policy: 'signed-policy' },
    }],
  })
  await failure(handler({ ...write, op: 'community.completeImage', input: { draftId: 'draft', imageId: 'image' } }), {
    code: 'MEDIA_INVALID',
    retryable: false,
    issues: [{ field: 'images', reason: 'invalid-size', index: 0 }],
  })
  await failure(handler({ ...write, op: 'community.cancelImages', input: { draftId: 'draft', imageIds: ['image'] } }), unavailable)
  const grant = {
    v: 1,
    op: 'community.imageGrant',
    input: { postId: 'post', imageIds: ['image'], view: 'public', variant: 'full' },
  } as const
  assert.deepEqual(await data(handler({ ...grant, sessionToken: 'expired-session' })), {
    token: 'test-token',
    expiresAtMs: initialTime + 90_000,
    images: [{ imageId: 'image', url: 'https://media.example.test/v1/community/image/image/full' }],
  })
  await failure(handler({ ...grant, mutation: write.mutation }), badRequest('mutation', 'unexpected_mutation'))
})

test('只返回已定义的审核和存储问题，通过客户端 typed call 保留 retryable', async () => {
  let bodyResult: 'pass' | 'rejected' | 'throw' = 'throw'
  const { handler, mutation, failNextReceipt, snapshot } = fixture({
    async reviewText(actor, { kind }) {
      assert.deepEqual(Object.keys(actor).sort(), ['nickname', 'userId'])
      if (kind === 'postTitle') {
        return 'pass'
      }
      if (bodyResult === 'throw') {
        throw Object.assign(new Error('SDK secret token'), { code: 'AUTH_REQUIRED', issues: [{ field: 'OPENID', reason: 'secret' }] })
      }
      return bodyResult
    },
    wrapPort: port => ({
      ...port,
      async list() {
        throw Object.assign(new Error('secret database query'), { code: 'NOT_FOUND', retryable: false })
      },
      async post() {
        throw new CommunityError('BAD_REQUEST', [
          { field: 'postId', reason: 'invalid' },
          { field: 'postId', reason: 'secret connection string' },
          { field: 'private-query-token', reason: 'invalid' },
        ])
      },
    }),
  })
  const client = createWechatCloud({ enabled: true, env: environmentId }, {
    cloud: {
      init: options => assert.deepEqual(options, { env: environmentId }),
      async callFunction({ name, config, data }) {
        assert.equal(name, 'precision_business')
        assert.deepEqual(config, { env: environmentId })
        return { result: await handler({ ...data, 'fixture-unrecognized-key': 'fixture-metadata' }) }
      },
    },
  })
  const { sessionToken } = await data(client.request(open))
  const submit = { v: 1, op: 'community.submitPost', input: draft, sessionToken, mutation: mutation('retry-review') } satisfies CommunityRequestV1<'community.submitPost'>
  function isPublishedSubmission(value: unknown): value is { postId: string, state: 'published' } {
    return typeof value === 'object' && value !== null && 'postId' in value && typeof value.postId === 'string'
      && 'state' in value && value.state === 'published'
  }
  const reviewUnavailable: CloudFailureV1['error'] = { code: 'REVIEW_UNAVAILABLE', retryable: true, issues: [{ field: 'body', reason: 'unavailable' }] }
  await failure(client.call(submit, isPublishedSubmission), reviewUnavailable)
  bodyResult = 'pass'
  await failure(client.call(submit, isPublishedSubmission), reviewUnavailable)
  const previous = [...snapshot().posts.values()][0]
  assert.ok(previous)
  const resubmit = { ...submit, input: { ...draft, postId: previous.postId, expectedRevision: previous.revision }, mutation: mutation('resubmit') } satisfies CommunityRequestV1<'community.submitPost'>
  assert.deepEqual(await data(client.call(resubmit, isPublishedSubmission)), {
    postId: previous.postId,
    revision: 2,
    state: 'published',
    submittedAtMs: initialTime,
    publishedAtMs: initialTime,
  })

  bodyResult = 'rejected'
  await failure(handler({ ...submit, input: { ...draft, draftId: 'rejected' }, mutation: mutation('reject') }), {
    code: 'CONTENT_REJECTED',
    retryable: false,
    issues: [{ field: 'body', reason: 'rejected' }],
  })
  bodyResult = 'pass'
  failNextReceipt()
  await failure(handler({ ...submit, input: { ...draft, draftId: 'storage' }, mutation: mutation('storage') }), unavailable)
  await failure(handler(list), unavailable)
  await failure(handler({ ...list, op: 'community.post', input: { postId: 'bad' } }), badRequest('postId', 'invalid'))
})
