import type { AuthorPostDetail } from '../../shared/cloud/community-author.ts'
import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import type { PostSubmissionInput } from '../../src/features/community/write.ts'
import type { HubMediaSend } from '../../src/features/community-media/platform.ts'
import type { WechatCommunityMediaUploadHost } from '../../src/platform/wechat/community-media.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与作者服务契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { createAuthorDraft, createAuthorDrafts, createAuthorDraftSubmission, restoreAuthorRevision } from '../../src/features/community-author/draft.ts'
import { addDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createComposeImageFactory, createComposeImages } from '../../src/features/community-media/compose-runtime.ts'
import { createCommunityWriter } from '../../src/features/community/write.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { scoreReport } from '../ranking-client/fixture.ts'

// 配图只走 Hub：可信目标是装配层固定的 origin + 应用根，上传地址由预留回包签发。
const target = { origin: 'https://hub.example', appPath: '/api/v1/apps/precision-speed' }
const uploadPath = '/private-file-uploads/01890f2c-0000-4000-8000-000000000001'
const buildConfig = {
  cloudEnv: 'compose-fixture',
  imageOrigin: 'https://compose-gateway.invalid',
  target,
}
const pending = { postId: 'new-post', revision: 1, state: 'pending', submittedAtMs: 100 }
const textResult = { ...pending, state: 'published', publishedAtMs: 100 }
const scoreAttachment = { report: scoreReport({ completedAt: 50 }), nodeLabel: '登记测速节点' }

type Upload = Parameters<NonNullable<WechatCommunityMediaUploadHost['uploadFile']>>[0]

function fixture(config: Partial<typeof buildConfig> = buildConfig, offeredUploadPath = uploadPath) {
  const requests: CloudRequestV1[] = []
  const transfers: { options: Upload, aborted: boolean }[] = []
  const slots = new Map<string, { localImageId: string, imageId: string, uploaded: boolean }>()
  let slotId = 0
  let actionId = 0
  let writeMode: 'save' | 'reject-image-index' | 'lost' | 'legacy-text' | 'conflict' = 'save'
  let saved: unknown = null
  let detail: AuthorPostDetail | undefined
  let sessionToken = 'session-1'
  let completion: Promise<void> | undefined
  const now = () => 100
  const cloud = createWechatCloud({ enabled: true, env: buildConfig.cloudEnv }, {
    cloud: {
      init() {},
      async callFunction({ data: { precisionBusinessRequest: request } }) {
        requests.push(structuredClone(request))
        const wrap = (result: unknown) => ({ result: { requestId: 'cloud-response', serverTimeMs: now(), ...result as object } })
        const ok = (data: unknown) => wrap({ ok: true, data })
        switch (request.op) {
          case 'identity.open':
            return ok({ sessionToken, nickname: '测速用户', canModerate: false, expiresAtMs: 1000 })
          case 'identity.session':
            return ok({ nickname: '测速用户', canModerate: false, expiresAtMs: 1000 })
          case 'community.submitPost': {
            const { imageIds, postId, expectedRevision } = request.input as PostSubmissionInput
            if (writeMode === 'reject-image-index' && imageIds.length) {
              // `422` 按有序 `imageIds` 的零基 `index` 指回具体图片。
              return wrap({
                ok: false,
                error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'imageIds', reason: 'invalid', index: 1 }] },
              })
            }
            if (writeMode === 'lost') {
              throw new Error('提交未到达')
            }
            if (writeMode === 'conflict') {
              return wrap({ ok: false, error: { code: 'CONFLICT', retryable: false } })
            }
            saved = {
              ...(writeMode === 'legacy-text' || !imageIds.length ? textResult : pending),
              ...(postId ? { postId, revision: expectedRevision! + 1 } : {}),
            }
            return ok(saved)
          }
          case 'community.draftStatus':
            return ok({ post: saved })
          case 'community.myPost':
            return ok(detail ?? {
              ...textResult,
              title: '测速',
              category: 'networkExperience',
              body: '测速正文',
              imageIds: [],
              imageCount: 0,
              topics: [],
            })
          default:
            throw new Error(`未知操作 ${request.op}`)
        }
      },
    },
  })
  const runtime = { call: cloud.call, identity: createIdentityClient(cloud, now) }
  const send: HubMediaSend = (request) => {
    const body = request.body as Record<string, unknown> | undefined
    const respond = (payload: { status: number, body?: unknown }) => ({ status: payload.status, body: payload.body })
    const path = request.path
    const promise = (async () => {
      if (path.endsWith('/image-reservations')) {
        const images = (body?.images ?? []) as { localImageId: string, sizeBytes: number, mime: string }[]
        const [{ localImageId }] = images
        requests.push({
          v: 1,
          op: 'community.reserveImages',
          sessionToken,
          mutation: { requestId: 'media-reserve', startedAtMs: now() },
          input: { draftId: 'compose-draft', images },
        } as never)
        const slot = slots.get(localImageId) ?? { localImageId, imageId: `asset-${++slotId}`, uploaded: false }
        slots.set(localImageId, slot)
        return respond({
          status: 200,
          body: {
            slots: [{
              localImageId: slot.localImageId,
              imageId: slot.imageId,
              expiresAtMs: 1000,
              uploaded: slot.uploaded,
              ...(slot.uploaded
                ? {}
                : {
                    uploadUrl: offeredUploadPath,
                    formFields: { uploadGrant: slot.imageId },
                  }),
            }],
          },
        })
      }
      if (path.endsWith('/completion')) {
        const imageId = path.split('/').at(-2)!
        requests.push({
          v: 1,
          op: 'community.completeImage',
          sessionToken,
          mutation: { requestId: 'media-complete', startedAtMs: now() },
          input: { draftId: 'compose-draft', imageId },
        } as never)
        await completion
        const slot = [...slots.values()].find(item => item.imageId === imageId)!
        slot.uploaded = true
        return respond({ status: 200, body: { imageId, state: 'ready', expiresAtMs: 1000 } })
      }
      if (path.endsWith('/image-cancellations')) {
        const { imageIds } = body as { imageIds: string[] }
        requests.push({
          v: 1,
          op: 'community.cancelImages',
          sessionToken,
          mutation: { requestId: 'media-cancel', startedAtMs: now() },
          input: { draftId: 'compose-draft', imageIds },
        } as never)
        for (const slot of slots.values()) {
          if (imageIds.includes(slot.imageId)) {
            slots.delete(slot.localImageId)
          }
        }
        return respond({ status: 200, body: { cancelledImageIds: imageIds } })
      }
      throw new Error(`未知媒体路由 ${path}`)
    })()
    return { promise, abort() {} }
  }
  const createImages = createComposeImageFactory({
    target: config.target,
    send,
    createActionKey: () => `compose-action-${++actionId}`,
    currentCredential: runtime.identity.currentCredential,
    now,
    source: {
      choose: async (_source, count) => ({ status: 'selected', paths: ['wxfile://first', 'wxfile://second', 'wxfile://third'].slice(0, count) }),
      inspect: async () => ({ status: 'readable', sizeBytes: 70, format: 'png', animated: false }),
    },
    uploadHost: {
      uploadFile(options) {
        const transfer = { options, aborted: false }
        transfers.push(transfer)
        return {
          abort() {
            transfer.aborted = true
            options.fail()
          },
          onProgressUpdate() {},
        }
      },
    },
  })
  const confirmation = createCommunityWriter(runtime.identity, runtime.call, now, () => 'submit-mutation')(() => {})
  const author = createCommunityAuthorClient(runtime)
  const drafts = createAuthorDrafts()
  const submission = createAuthorDraftSubmission({ identity: runtime.identity, author, confirmation, retain: drafts.retain, now })
  const draft = createAuthorDraft('compose-draft', createImages)
  Object.assign(draft.text, { category: 'networkExperience', title: '测速', body: '测速正文' })
  draft.topics = addDraftTopic([], { name: '晚高峰' }).topics
  const media = draft.images!
  return {
    draft,
    drafts,
    confirmation,
    media,
    transfers,
    createImages,
    author,
    get writes() { return requests.filter(({ op }) => op === 'community.submitPost') },
    get communityRequests() { return requests.filter(({ op }) => op.startsWith('community.')) },
    submit: (selected = draft) => submission.submit(selected),
    setPost(post: AuthorPostDetail) {
      detail = post
      const { postId, revision, state, submittedAtMs } = post
      saved = { postId, revision, state, submittedAtMs, ...(post.state === 'published' ? { publishedAtMs: post.publishedAtMs } : {}) }
    },
    async switchAccountWithSameNickname() {
      runtime.identity.invalidateSession(sessionToken)
      sessionToken = 'session-2'
      await this.login()
    },
    blockCompletion() {
      const { promise, resolve } = Promise.withResolvers<void>()
      completion = promise
      return resolve
    },
    setMode(mode: typeof writeMode) { writeMode = mode },
    async login() {
      const first = submission.submit(draft)
      await setImmediate()
      confirmation.login()
      assert.equal(await first, '')
    },
    async selectOne() {
      await media.select('album')
      for (const image of media.getSnapshot().images.slice(1)) {
        media.remove(image.localImageId)
      }
    },
  }
}

test('缺省、部分配置及无效地址均不开放配图，文字与测速附件仍可发布', async () => {
  assert.equal(createComposeImages, undefined)
  assert.equal(createAuthorDraft().images, undefined)
  for (const config of [
    {},
    { ...buildConfig, target: undefined },
    { ...buildConfig, target: { origin: 'http://hub.example', appPath: target.appPath } },
    { ...buildConfig, target: { origin: `${target.origin}/`, appPath: target.appPath } },
    { ...buildConfig, target: { origin: `${target.origin}?key=value`, appPath: target.appPath } },
    { ...buildConfig, target: { origin: `${target.origin}\n`, appPath: target.appPath } },
    { ...buildConfig, target: { origin: 'https://user:password@hub.example', appPath: target.appPath } },
    { ...buildConfig, target: { origin: target.origin, appPath: '' } },
  ]) {
    const f = fixture(config)
    assert.equal(f.draft.images, undefined, JSON.stringify(config))
    f.draft.scoreAttachment = scoreAttachment
    await f.login()
    assert.equal(await f.submit(), '')
    assert.deepEqual(f.transfers, [])
    assert.deepEqual(f.communityRequests.map(({ op }) => op), ['community.submitPost'])
    const [write] = f.writes
    assert.deepEqual((write.input as PostSubmissionInput).imageIds, [])
    assert.deepEqual((write.input as PostSubmissionInput).scoreReport, scoreAttachment.report)
    assert.equal(f.draft.post?.state, 'published')
  }
})

test('配置开启后游客可预选，登录返回后再次确认才上传，只重试失败图并按首图顺序提交', async () => {
  const f = fixture()
  f.draft.scoreAttachment = scoreAttachment
  await f.media.select('album')
  assert.equal(f.media.getSnapshot().images.length, 3)
  const cancelled = f.submit()
  await setImmediate()
  f.confirmation.cancelLogin()
  assert.equal(await cancelled, '')
  await f.login()
  assert.equal(f.media.getSnapshot().images.length, 3)
  assert.deepEqual(f.communityRequests, [])
  assert.deepEqual(f.transfers, [])

  const first = f.submit()
  await setImmediate()
  assert.equal(await f.submit(), '')
  assert.equal(f.transfers[0].options.url, `${target.origin}${uploadPath}`)
  f.transfers[0].options.success({ statusCode: 204 })
  await setImmediate()
  assert.equal(f.media.getSnapshot().uploadedCount, 1)
  f.transfers[1].options.fail()
  await setImmediate()
  f.transfers[2].options.success({ statusCode: 204 })
  assert.match(await first, /重试失败的图片/)
  assert.deepEqual(f.media.getSnapshot().images.map(image => image.status), ['uploaded', 'failed', 'uploaded'])
  assert.deepEqual(f.writes, [])

  f.media.moveToCover(f.media.getSnapshot().images[2].localImageId)
  const retry = f.submit()
  await setImmediate()
  assert.deepEqual(f.transfers.map(({ options }) => options.filePath), ['wxfile://first', 'wxfile://second', 'wxfile://third', 'wxfile://second'])
  f.transfers[3].options.success({ statusCode: 204 })
  assert.equal(await retry, '')
  assert.equal(f.writes.length, 1)
  assert.deepEqual(f.writes[0].input, {
    draftId: 'compose-draft',
    category: 'networkExperience',
    title: '测速',
    body: '测速正文',
    topics: [{ name: '晚高峰' }],
    scoreReport: scoreAttachment.report,
    imageIds: ['asset-3', 'asset-1', 'asset-2'],
  })
  assert.equal(f.draft.post?.state, 'pending')
})

test('配置开启后仍拒绝落在私有上传入口之外的签发地址，不传文件也不提交帖子', async () => {
  const f = fixture(buildConfig, 'https://other-bucket.cos.ap-shanghai.myqcloud.com/')
  await f.selectOne()
  await f.login()
  assert.match(await f.submit(), /重试失败的图片/)
  assert.deepEqual(f.transfers, [])
  assert.deepEqual(f.writes, [])
})

test('服务端按有序 imageIds 的 index 标出问题图时保留其余就绪项，不自动剥图重发', async () => {
  const f = fixture()
  await f.media.select('album')
  await f.login()
  f.setMode('reject-image-index')
  const rejected = f.submit()
  await setImmediate()
  f.transfers[0].options.success({ statusCode: 204 })
  await setImmediate()
  f.transfers[1].options.success({ statusCode: 204 })
  await setImmediate()
  f.transfers[2].options.success({ statusCode: 204 })
  // 只指出第 2 张（零基 1），其余两张仍是就绪状态。
  assert.match(await rejected, /第 2 张图片未通过校验/)
  const images = f.media.getSnapshot().images
  assert.deepEqual(images.map(image => image.status), ['uploaded', 'uploaded', 'uploaded'])
  assert.equal(images[1].issue, true)
  assert.equal(images[0].issue, undefined)
  assert.equal(images[2].issue, undefined)
  // 未自动重发：写请求只有那一次。
  assert.equal(f.writes.length, 1)
  assert.equal(f.draft.post, undefined)
  // 不换键、不剥图：再次确认前必须先替换或移除被标记的图。
  assert.match(await f.submit(), /请先移除或更换未通过审核的图片/)
})

test('中止保留已封存图，离页清理未提交槽位并忽略迟到上传回执', async () => {
  const f = fixture()
  await f.media.select('album')
  await f.login()
  const first = f.submit()
  await setImmediate()
  f.transfers[0].options.success({ statusCode: 204 })
  await setImmediate()
  assert.equal(f.media.cancelUpload(), true)
  assert.equal(await first, '')
  assert.equal(f.transfers[1].aborted, true)
  f.transfers[1].options.success({ statusCode: 204 })
  assert.equal(f.media.getSnapshot().uploadedCount, 1)
  assert.equal(f.media.getSnapshot().images.length, 3)
  await setImmediate()
  assert.deepEqual(f.communityRequests.at(-1)?.input, { draftId: 'compose-draft', imageIds: ['asset-2'] })

  const retry = f.submit()
  await setImmediate()
  assert.equal(f.transfers[2].options.filePath, 'wxfile://second')
  f.confirmation.dispose()
  f.media.discard()
  assert.equal(await retry, '')
  await setImmediate()
  assert.equal(f.transfers[2].aborted, true)
  assert.equal(f.media.getSnapshot().images.length, 0)
  assert.deepEqual(f.communityRequests.filter(({ op }) => op === 'community.cancelImages').map(({ input }) => input), [
    { draftId: 'compose-draft', imageIds: ['asset-2'] },
    { draftId: 'compose-draft', imageIds: ['asset-1', 'asset-3'] },
  ])
  assert.deepEqual(f.writes, [])
})

test('结果未知时以草稿查询和冻结附件、图片顺序、话题及幂等键重放，不发起第二轮上传', async () => {
  const f = fixture()
  f.draft.scoreAttachment = scoreAttachment
  await f.selectOne()
  await f.login()
  f.setMode('lost')
  const complete = f.blockCompletion()
  const lost = f.submit()
  await setImmediate()
  assert.deepEqual(f.communityRequests.map(({ op }) => op), ['community.reserveImages'])
  f.transfers[0].options.success({ statusCode: 204 })
  await setImmediate()
  assert.deepEqual(f.communityRequests.map(({ op }) => op), ['community.reserveImages', 'community.completeImage'])
  assert.equal(f.draft.attempt, undefined)
  complete()
  assert.match(await lost, /暂时无法确认提交结果/)
  const frozen = f.drafts.unresolved('测速用户', 'session-1')!
  assert.equal(frozen, f.draft)
  assert.equal(Object.isFrozen(frozen.attempt?.command.input), true)
  assert.equal(Object.isFrozen(frozen.attempt?.command.input.imageIds), true)
  assert.equal(Object.isFrozen(frozen.attempt?.command.input.scoreReport), true)
  f.draft.text.body = '用户草稿中的另一版本'
  f.draft.topics = []
  f.draft.scoreAttachment = undefined
  f.setMode('save')
  assert.equal(await f.submit(), '')
  assert.equal(f.transfers.length, 1)
  assert.deepEqual(f.writes[1], f.writes[0])
  assert.equal(f.communityRequests.at(-2)?.op, 'community.draftStatus')
  assert.equal(f.draft.post?.state, 'pending')
})

test('带图写入收到文字发布回执时仍保持待确认，作者详情缺少原图 ID 时不显示成功', async () => {
  const f = fixture()
  await f.selectOne()
  await f.login()
  f.setMode('legacy-text')
  const sending = f.submit()
  await setImmediate()
  f.transfers[0].options.success({ statusCode: 204 })
  assert.match(await sending, /暂时无法确认提交结果/)
  assert.equal(f.draft.post, undefined)
  assert.equal(f.draft.attempt?.outcome, 'uncertain')
  assert.equal(f.communityRequests.at(-1)?.op, 'community.myPost')
})

const rejectedReport = {
  ...pending,
  revision: 2,
  state: 'rejected' as const,
  category: 'networkExperience' as const,
  title: '测速',
  body: '测速正文',
  imageIds: ['bound-first', 'bound-problem', 'bound-third'],
  imageCount: 3,
  coverImageId: 'bound-first',
  topics: [{ topicId: 'a'.repeat(64), name: '上海网络' }, { name: '网速波动' }],
  attachment: {
    source: 'userShared' as const,
    nodeLabel: '登记测速节点',
    downloadBps: 300_000_000,
    uploadBps: 30_000_000,
    latencyMs: 20,
    networkType: 'wifi' as const,
  },
  issues: [{ field: 'imageIds', index: 1, reason: 'rejected' }],
  revisionDraft: { draftId: 'original-rich-draft' },
}

test('冷启动从作者快照恢复当版，只有问题图能替换且不改变其余图片顺序', async () => {
  const f = fixture()
  await f.login()
  f.setPost(rejectedReport)
  const detail = await f.author.myPost(rejectedReport.postId, 'session-1')
  assert.equal(detail.state, 'rejected')
  const restored = restoreAuthorRevision(detail, '测速用户', 'session-1', f.createImages)!
  assert.deepEqual(restored.confirmedAttachment, rejectedReport.attachment)
  assert.match(await f.submit(restored), /移除或更换/)
  assert.deepEqual(restored.images!.getSnapshot().images.map(image => [image.localImageId, 'issue' in image]), [
    ['bound-first', false],
    ['bound-problem', true],
    ['bound-third', false],
  ])
  assert.equal(restored.images!.remove('bound-first'), false)
  assert.equal(restored.images!.moveToCover('bound-third'), false)
  assert.equal((await restored.images!.select('album', 'bound-third')).status, 'busy')
  assert.equal((await restored.images!.select('camera', 'bound-problem')).status, 'added')
  const sending = f.submit(restored)
  await setImmediate()
  assert.equal(f.transfers.length, 1)
  f.transfers[0].options.success({ statusCode: 204 })
  assert.equal(await sending, '')
  assert.deepEqual(f.writes[0].input, {
    draftId: 'original-rich-draft',
    postId: rejectedReport.postId,
    expectedRevision: 2,
    category: 'networkExperience',
    title: '测速',
    body: '测速正文',
    imageIds: ['bound-first', 'asset-1', 'bound-third'],
    topics: [{ topicId: 'a'.repeat(64) }, { name: '网速波动' }],
    reuseConfirmedAttachment: true,
  })
  assert.equal(restored.post?.revision, 3)
})

test('旧本地草稿能以原标识移除最后一张问题图，保留话题与已确认的附件', async () => {
  const f = fixture()
  await f.login()
  const { revisionDraft, ...detail } = rejectedReport
  const old = createAuthorDraft(revisionDraft.draftId, f.createImages)
  old.post = { ...pending, revision: detail.revision, state: 'rejected' }
  Object.assign(old.text, { category: detail.category, title: '已在旧草稿中编辑', body: detail.body })
  const restored = restoreAuthorRevision({
    ...detail,
    imageIds: ['bound-first'],
    coverImageId: 'bound-first',
    imageCount: 1,
    issues: [{ field: 'imageIds', index: 0, reason: 'rejected' }],
  }, '测速用户', 'session-1', f.createImages, old)!
  assert.equal(restored.images!.remove('bound-first'), true)
  assert.equal(await f.submit(restored), '')
  assert.deepEqual(f.writes.map(({ input }) => input), [{
    draftId: revisionDraft.draftId,
    postId: detail.postId,
    expectedRevision: detail.revision,
    category: detail.category,
    title: '已在旧草稿中编辑',
    body: detail.body,
    imageIds: [],
    topics: [{ topicId: 'a'.repeat(64) }, { name: '网速波动' }],
    reuseConfirmedAttachment: true,
  }])
  assert.equal(f.transfers.length, 0)
  assert.equal(restored.post?.state, 'published')
})

test('暂不可用原样重试复用原图，收到冲突后识别下架并拒绝同昵称换号继续提交', async () => {
  const f = fixture()
  await f.login()
  const detail = {
    ...rejectedReport,
    state: 'reviewUnavailable' as const,
  }
  const original = restoreAuthorRevision(detail, '测速用户', 'session-1')!
  original.text.body = '被本机误改的内容'
  original.topics = []
  assert.equal(await f.submit(original), '')
  assert.deepEqual(f.writes[0].input, {
    draftId: 'original-rich-draft',
    postId: detail.postId,
    expectedRevision: detail.revision,
    category: detail.category,
    title: detail.title,
    body: detail.body,
    imageIds: detail.imageIds,
    retryUnchanged: true,
  })
  assert.equal(f.transfers.length, 0)

  const stale = restoreAuthorRevision(detail, '测速用户', 'session-1')!
  f.setPost({ postId: detail.postId, title: detail.title, revision: 4, submittedAtMs: 100, state: 'takenDown' })
  f.setMode('conflict')
  assert.match(await f.submit(stale), /已下架/)
  assert.equal(stale.attempt, undefined)
  assert.equal(stale.post?.state, 'takenDown')
  const switched = restoreAuthorRevision(detail, '测速用户', 'session-1')!
  await f.switchAccountWithSameNickname()
  const count = f.communityRequests.length
  assert.match(await f.submit(switched), /最初提交/)
  assert.equal(f.communityRequests.length, count)
})

test('原样重试结果不明时先查询原稿，沿用冻结请求和回执键且不上传', async () => {
  const f = fixture()
  await f.login()
  const detail = { ...rejectedReport, state: 'reviewUnavailable' as const }
  f.setPost(detail)
  const draft = restoreAuthorRevision(detail, '测速用户', 'session-1', f.createImages)!
  f.setMode('lost')
  const first = f.submit(draft)
  assert.equal(await f.submit(draft), '')
  assert.match(await first, /暂时无法确认/)
  assert.equal(draft.attempt?.outcome, 'uncertain')
  assert.equal(f.writes.length, 1)
  f.setMode('save')
  assert.equal(await f.submit(draft), '')
  assert.deepEqual(f.writes[1], f.writes[0])
  assert.equal(draft.post?.revision, detail.revision + 1)
  assert.equal(f.transfers.length, 0)
})

test('旧失败稿的未确认测速报告仍在本机时可随原图原样重试', async () => {
  const f = fixture()
  await f.login()
  const old = createAuthorDraft(rejectedReport.revisionDraft.draftId, f.createImages)
  old.post = { ...pending, revision: rejectedReport.revision, state: 'reviewUnavailable' }
  old.scoreAttachment = scoreAttachment
  old.topics = addDraftTopic([], { name: '网速波动' }).topics
  const detail = { ...rejectedReport, state: 'reviewUnavailable' as const, attachment: undefined, topics: [{ name: '网速波动' }] }
  const draft = restoreAuthorRevision(detail, '测速用户', 'session-1', f.createImages, old)!
  assert.equal(await f.submit(draft), '')
  assert.deepEqual(f.writes[0].input, {
    draftId: old.draftId,
    postId: detail.postId,
    expectedRevision: detail.revision,
    category: detail.category,
    title: detail.title,
    body: detail.body,
    imageIds: detail.imageIds,
    topics: [{ name: '网速波动' }],
    scoreReport: scoreAttachment.report,
  })
  assert.equal(f.transfers.length, 0)
})
