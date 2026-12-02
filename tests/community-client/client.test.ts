import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { createCommunityTopicClient } from '../../src/features/community-hashtags/public-client.ts'
import { openCommunityTopic } from '../../src/features/community-hashtags/public-runtime.ts'
import { createCommunityClient, isMissingPost } from '../../src/features/community/index.ts'
import { formatScoreAttachmentByline, presentPublicScoreAttachment, scoreAttachmentReadingsNote } from '../../src/features/community/score-attachment.ts'
import { createModerationClient } from '../../src/features/moderation/client.ts'
import { createWechatCloudRuntime } from '../../src/platform/wechat/cloud-runtime.ts'
import { goBack, openPage } from '../../src/platform/wechat/navigation.ts'
import { cloudHost, failure, page, postDetail, postSummary, reply, success } from './fixture.ts'

const orderedTopics = [
  { topicId: 'latency', name: '网络延迟' },
  { topicId: 'router', name: '路由器摆放' },
  { topicId: 'wifi', name: '无线覆盖' },
  { topicId: 'fiber', name: '光纤入户' },
  { topicId: 'peak', name: '晚高峰掉速' },
]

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
  ].map(data => ({ name: 'precision_business', config: { env: 'test-env' }, data: { precisionBusinessRequest: { v: 1, ...data } } })))
})

test('公开列表兼容旧帖和有序摘要，详情末项也能打开聚合并沿页面栈返回', async (t) => {
  const legacy = {
    postId: 'legacy',
    category: 'broadbandPlan',
    title: '宽带套餐',
    excerpt: '只有文字',
    nickname: '网友 0709',
    publishedAtMs: 900,
    replyCount: 0,
  }
  const summary = postSummary('tagged', { topics: orderedTopics.slice(0, 2), moreTopics: 3 })
  const broadband = postSummary('tagged-broadband', {
    category: 'broadbandPlan',
    publishedAtMs: 900,
    topics: [orderedTopics[0]],
  })
  const taggedDetail = { ...postDetail, ...summary, topics: orderedTopics, mine: true }
  const f = cloudHost(({ op, input }) => {
    switch (op) {
      case 'community.list': return success(page([summary, legacy], 'more'))
      case 'community.post': return success(input.postId === summary.postId
        ? taggedDetail
        : { ...legacy, body: legacy.excerpt, revision: 1 })
      case 'community.topicPosts': {
        const topic = orderedTopics.find(topic => topic.topicId === input.topicId)
        if (!topic) {
          return failure('NOT_FOUND')
        }
        const items = topic.topicId === 'latency' ? [summary, broadband] : [summary]
        return success({ ...page(items), topic: { ...topic, publicPostCount: items.length } })
      }
      default: throw new Error(op)
    }
  })
  const { call } = createWechatCloudRuntime('test', f.host)
  const client = createCommunityClient(call)
  const topics = createCommunityTopicClient(call)
  const communityUrl = '/pages/community/index'
  const detailUrl = '/pages/community/detail?postId=tagged'
  const stack = [communityUrl]
  Object.defineProperties(globalThis, {
    wx: {
      configurable: true,
      value: {
        async navigateTo({ url }: { url: string }) { stack.push(url) },
        async navigateBack({ delta }: { delta: number }) { stack.splice(-delta) },
      },
    },
    getCurrentPages: { configurable: true, value: () => stack },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'wx')
    Reflect.deleteProperty(globalThis, 'getCurrentPages')
  })

  const legacyWithDefaults = { ...legacy, topics: [], moreTopics: false, imageCount: 0 }
  const list = await client.list()
  assert.deepEqual(list, page([summary, legacyWithDefaults], 'more'))
  assert.deepEqual(await client.post({ postId: legacy.postId }), {
    ...legacyWithDefaults,
    body: legacy.excerpt,
    revision: 1,
    imageIds: [],
  })

  const listTopicId = list.items[0].topics[0].topicId
  await openCommunityTopic(listTopicId)
  assert.deepEqual(stack, [communityUrl, '/pages/community/topic?topicId=latency'])
  const topicPage = await topics.topicPosts({ topicId: listTopicId })
  assert.deepEqual(topicPage.items.map(item => item.category), ['networkExperience', 'broadbandPlan'])
  assert.deepEqual(topicPage.items.map(item => item.publishedAtMs), [1000, 900])
  await goBack('community')
  assert.deepEqual(stack, [communityUrl])

  await openPage({ path: 'pages/community/detail', query: { postId: summary.postId } })
  const detail = await client.post({ postId: summary.postId }, 'local-fixture-session')
  assert.deepEqual(detail, taggedDetail)
  await openCommunityTopic(detail.topics[4].topicId)
  assert.deepEqual(stack, [communityUrl, detailUrl, '/pages/community/topic?topicId=peak'])
  const detailTopicPage = await topics.topicPosts({ topicId: detail.topics[4].topicId })
  assert.equal(detailTopicPage.topic.name, '晚高峰掉速')
  assert.equal(detailTopicPage.topic.publicPostCount, 1)
  await goBack('community')
  assert.deepEqual(stack, [communityUrl, detailUrl])
  const detailRequest = f.calls.map(call => call.data.precisionBusinessRequest)
    .find(request => 'postId' in request.input && request.input.postId === 'tagged')
  assert.deepEqual(detailRequest, {
    v: 1,
    op: 'community.post',
    input: { postId: 'tagged' },
    sessionToken: 'local-fixture-session',
  })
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
    page([{ ...summary, imageCount: 0, coverImageId: 'cover-id' }]),
    page([{ ...summary, imageCount: 1, coverImageId: 'https://private.test/asset' }]),
    page([{ ...summary, topics: ['测速'] }]),
    page([{ ...summary, topics: null }]),
    page([{ ...summary, topics: orderedTopics.slice(0, 3) }]),
    page([{ ...summary, topics: [orderedTopics[0], orderedTopics[0]] }]),
    page([{ ...summary, topics: [{ ...orderedTopics[0], name: '#网络延迟' }] }]),
    page([{ ...summary, topics: [{ ...orderedTopics[0], ownerId: 'private' }] }]),
    page([{ ...summary, topics: orderedTopics.slice(0, 1), moreTopics: 1 }]),
    page([{ ...summary, topics: orderedTopics.slice(0, 2), moreTopics: 4 }]),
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
  response = page([{ ...summary, topics: orderedTopics.slice(0, 2), moreTopics: 0 }])
  assert.deepEqual(await client.list(), response)

  response = { ...postDetail, topics: orderedTopics }
  assert.deepEqual(await client.post({ postId: 'post-1' }), response)

  for (const value of [
    { ...postDetail, postId: 'different' },
    { ...postDetail, body: ' ' },
    { ...postDetail, topics: [...orderedTopics, { topicId: 'extra', name: '新增话题' }] },
    { ...postDetail, topics: orderedTopics, moreTopics: 2 },
    { ...postDetail, topics: [orderedTopics[0], orderedTopics[0]] },
    { ...postDetail, imageIds: ['image'] },
    { ...postDetail, imageCount: 2, imageIds: ['image', 'image'] },
    { ...postDetail, imageCount: 1, imageIds: ['image'], coverImageId: 'different-image' },
    { ...postDetail, imageCount: 1, imageIds: ['image\n'] },
    { ...postDetail, imageCount: 1, imageIds: ['image'], rawObjectKey: 'private/key' },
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

test('公开详情按查看者的单位呈现用户分享附件，并兼容无附件的投影', async () => {
  let response: unknown = postDetail
  const cloud = cloudHost(() => success(response))
  const client = createCommunityClient(createWechatCloudRuntime('test', cloud.host).call)
  const input = { postId: postDetail.postId }
  const readings = {
    nodeLabel: '华东测速节点',
    source: 'userShared',
    downloadBps: 80_000_000,
    uploadBps: 4_000_000,
    latencyMs: 0,
  }
  const networks = [
    ['wifi', 'Wi-Fi'],
    ['2g', '2G'],
    ['3g', '3G'],
    ['4g', '4G'],
    ['5g', '5G'],
    ['unknown', '未知'],
  ]

  assert.equal((await client.post(input)).attachment, undefined)
  for (const [networkType, network] of networks) {
    response = { ...postDetail, attachment: { ...readings, networkType } }
    const { attachment } = await client.post(input)
    assert.ok(attachment)
    assert.deepEqual(presentPublicScoreAttachment(attachment, 'MB/s'), {
      nodeLabel: readings.nodeLabel,
      source: '用户分享',
      byline: `用户分享 · ${readings.nodeLabel} · ${network}`,
      network,
      metrics: {
        download: { value: '10 MB/s', ariaLabel: '下载 10 MB/s' },
        upload: { value: '0.5 MB/s', ariaLabel: '上传 0.5 MB/s' },
        latency: { value: '0 ms', ariaLabel: '延迟 0 ms' },
      },
    })
    const { metrics } = presentPublicScoreAttachment(attachment, 'Mbps')
    assert.equal(metrics.download.value, '80 Mbps')
    assert.equal(metrics.upload.value, '4 Mbps')
  }
  // T29 C5：帖内标识统一为「来源 · 节点 · 网络」；T29 C6：免责句只提来源与验证程度，
  // 不暴露节点（D-06），排行页、帖子详情与发帖预览共用这一句。
  assert.equal(scoreAttachmentReadingsNote, '延迟为请求延迟。用户分享的设备读数，未经测速服务独立验证。')
  assert.equal(
    formatScoreAttachmentByline({ source: '用户分享', nodeLabel: '华东测速节点', network: 'Wi-Fi' }),
    '用户分享 · 华东测速节点 · Wi-Fi',
  )
  assert.equal(
    formatScoreAttachmentByline({ nodeLabel: '华东测速节点', network: 'Wi-Fi' }),
    '华东测速节点 · Wi-Fi',
    '发帖抽屉不重复来源，但节点与网络都要在',
  )

  response = { ...postDetail, attachment: { ...readings, source: 'verified', networkType: 'wifi' } }
  await assert.rejects(client.post(input), { reason: 'invalid-response' })
  response = { ...postDetail, attachment: { ...readings, networkType: 'wifi', finishedAtMs: 500 } }
  await assert.rejects(client.post(input), { reason: 'invalid-response' })
})

test('公共列表、话题、详情、作者及举报读取接受带图投影并保留顺序和权限边界', async () => {
  const [first, second] = ['ordered-b', 'ordered-a']
  const summary = postSummary('post-1', { imageCount: 2, coverImageId: first, topics: [orderedTopics[0]] })
  const detail = {
    ...summary,
    body: '测速截图和现场照片',
    revision: 2,
    imageIds: [first, second],
    attachment: {
      nodeLabel: '测速节点',
      source: 'userShared',
      downloadBps: 500_000_000,
      uploadBps: 50_000_000,
      latencyMs: 15,
      networkType: 'wifi',
    },
  }
  const publicTopic = { ...orderedTopics[0], publicPostCount: 1 }
  const authorRow = {
    postId: summary.postId,
    state: 'pending',
    title: summary.title,
    revision: detail.revision,
    submittedAtMs: 1000,
    imageCount: detail.imageCount,
    coverImageId: first,
  }
  const authorPost = { ...authorRow, body: detail.body, category: summary.category, imageIds: detail.imageIds, topics: [] }
  const report = {
    reportId: 'report-1',
    targetType: 'post',
    postId: summary.postId,
    reportedAtMs: 1500,
    reason: 'other',
    state: 'pending',
    preview: summary.excerpt,
    targetRevision: detail.revision,
    imageIds: detail.imageIds,
  }
  const cloud = cloudHost(({ op }) => {
    switch (op) {
      case 'identity.session': return success({ expiresAtMs: 4_102_444_800_000, nickname: '测试维护者', canModerate: true })
      case 'community.list': return success(page([summary, postSummary('no-image')]))
      case 'community.post': return success(detail)
      case 'community.topicPosts': return success({ ...page([summary]), topic: publicTopic })
      case 'community.mine': return success(page([authorRow]))
      case 'community.myPost': return success(authorPost)
      case 'moderation.report': return success(report)
      default: throw new Error(op)
    }
  })
  const runtime = createWechatCloudRuntime('local-test', cloud.host)
  const publicReads = createCommunityClient(runtime.call)
  const topic = createCommunityTopicClient(runtime.call)
  const author = createCommunityAuthorClient(runtime)
  const moderation = createModerationClient(runtime.call)

  const list = await publicReads.list()
  assert.deepEqual(list.items.map(post => [post.coverImageId, post.imageCount]), [[first, 2], [undefined, 0]])
  assert.deepEqual((await topic.topicPosts({ topicId: publicTopic.topicId })).items, [summary])
  assert.deepEqual(await publicReads.post({ postId: summary.postId }), detail)
  assert.equal(cloud.calls.every(call => !('sessionToken' in call.data)), true)

  await assert.rejects(author.myPost(summary.postId, 'guest'), { code: 'AUTH_REQUIRED' })
  await runtime.identity.refreshSession()
  const token = 'local-fixture-session'
  assert.deepEqual((await author.mine({}, token)).items, [authorRow])
  assert.deepEqual(await author.myPost(summary.postId, token), authorPost)
  assert.deepEqual(await moderation.detail(report.reportId, token), report)
  await assert.rejects(moderation.detail('report-other', token), { reason: 'invalid-response' })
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
