import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { createCommunityClient, isMissingPost } from '../../src/features/community/index.ts'
import { createWechatCloudRuntime } from '../../src/platform/wechat/cloud-runtime.ts'
import { cloudHost, failure, page, postDetail, postSummary, reply, success } from './fixture.ts'

test('未装配云环境时不初始化云、不读取凭据，也不发起社区请求', async () => {
  const f = cloudHost(() => success(page([])))
  for (const env of [undefined, '', '  ']) {
    const runtime = createWechatCloudRuntime(env, f.host)
    await assert.rejects(createCommunityClient(runtime.call).list(), { reason: 'not-configured' })
  }
  assert.deepEqual(f.inits, [])
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.storageReads, [])
})

test('三种社区请求使用 V1 游客信封并与共享身份复用同一个云环境', async () => {
  const all = page([postSummary()], 'next-all')
  const broadband = page([postSummary('post-2', { category: 'broadbandPlan' })])
  const replies = page([reply])
  const f = cloudHost(({ op, input }) => {
    switch (op) {
      case 'community.list': return success('category' in input ? broadband : all)
      case 'community.post': return success(postDetail)
      case 'community.replies': return success(replies)
      case 'identity.session': return success({ expiresAtMs: 4_102_444_800_000, nickname: '网友 0709', canModerate: false })
      default: throw new Error(op)
    }
  })
  const runtime = createWechatCloudRuntime(' test-env ', f.host)
  const client = createCommunityClient(runtime.call)
  assert.deepEqual(f.calls, [])
  assert.equal(runtime.identity.currentSession().status, 'guest')

  assert.deepEqual(await client.list(), all)
  assert.deepEqual(await client.list({ category: 'broadbandPlan', cursor: 'next-bb', limit: 5 }), broadband)
  assert.deepEqual(await client.post({ postId: 'post-1' }), postDetail)
  assert.equal((await runtime.identity.refreshSession()).status, 'valid')
  assert.deepEqual(await client.replies({ postId: 'post-1', cursor: 'reply-page-2' }), replies)

  assert.deepEqual(f.inits, ['test-env'])
  assert.deepEqual(f.storageReads, ['precision-speed:identity:v1:test-env'])
  assert.deepEqual(f.calls, [
    { op: 'community.list', input: {} },
    { op: 'community.list', input: { category: 'broadbandPlan', cursor: 'next-bb', limit: 5 } },
    { op: 'community.post', input: { postId: 'post-1' } },
    { op: 'identity.session', input: {}, sessionToken: 'local-fixture-session' },
    { op: 'community.replies', input: { postId: 'post-1', cursor: 'reply-page-2' } },
  ].map(data => ({ name: 'precision_business', config: { env: 'test-env' }, data: { v: 1, ...data } })))
})

test('严格校验社区 DTO、时间锚点、分类及详情 ID', async () => {
  let response: unknown
  const f = cloudHost(() => success(response))
  const client = createCommunityClient(createWechatCloudRuntime('test', f.host).call)
  const invalid = { reason: 'invalid-response' }
  const summary = postSummary()
  for (const value of [
    { items: [], nextCursor: '' },
    { ...page([]), nextCursor: '' },
    { ...page([]), unknown: 1 },
    page([summary], null, 999),
    page([{ ...summary, imageCount: 1 }]),
    page([{ ...summary, topics: ['测速'] }]),
    page([{ ...summary, replyCount: '1' }]),
    page([{ ...summary, mine: false }]),
    page([{ ...summary, ownerId: 'private' }]),
    page([{ ...summary, category: 'other' }]),
  ]) {
    response = value
    await assert.rejects(client.list(), invalid)
  }
  response = page([summary])
  await assert.rejects(client.list({ category: 'broadbandPlan' }), invalid)
  response = page([summary, summary])
  await assert.rejects(client.list({ limit: 1 }), invalid)
  response = page([], 'next-visible')
  assert.deepEqual(await client.list(), response)

  for (const value of [
    { ...postDetail, postId: 'different' },
    { ...postDetail, body: ' ' },
    { ...postDetail, imageIds: ['image'] },
    { ...postDetail, revision: 0 },
    { ...postDetail, attachment: {} },
  ]) {
    response = value
    await assert.rejects(client.post({ postId: 'post-1' }), invalid)
  }
  response = page([{ ...reply, publishedAtMs: -1 }])
  await assert.rejects(client.replies({ postId: 'post-1' }), invalid)
  response = page([{ ...reply, mine: true }])
  assert.deepEqual(await client.replies({ postId: 'post-1' }), response)
})

test('不可见主帖和回复请求映射为同一不可用状态，传输错误可区分', async () => {
  const f = cloudHost(({ op }) => {
    if (op === 'community.list') {
      throw new Error('fixture transport failure')
    }
    return failure('NOT_FOUND')
  })
  const client = createCommunityClient(createWechatCloudRuntime('test', f.host).call)
  await assert.rejects(client.post({ postId: 'removed' }), isMissingPost)
  await assert.rejects(client.replies({ postId: 'removed' }), isMissingPost)
  await assert.rejects(client.list(), { reason: 'transport' })
})
