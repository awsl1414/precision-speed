import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import type { PostSubmissionInput } from '../../src/features/community/write.ts'
import type { WechatCommunityMediaUploadHost } from '../../src/platform/wechat/community-media.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与作者服务契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { createAuthorDraft, createAuthorDrafts, createAuthorDraftSubmission } from '../../src/features/community-author/draft.ts'
import { addDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createComposeImageFactory, createComposeImages } from '../../src/features/community-media/compose-runtime.ts'
import { createCommunityWriter } from '../../src/features/community/write.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { scoreReport } from '../ranking-client/fixture.ts'

const buildConfig = {
  cloudEnv: 'compose-fixture',
  imageOrigin: 'https://compose-gateway.invalid',
  uploadOrigin: 'https://compose-fixture-100000.cos.ap-shanghai.myqcloud.com',
}
const pending = { postId: 'new-post', revision: 1, state: 'pending', submittedAtMs: 100 }
const textResult = { ...pending, state: 'published', publishedAtMs: 100 }
const scoreAttachment = { report: scoreReport({ completedAt: 50 }), nodeLabel: '登记测速节点' }

type Upload = Parameters<NonNullable<WechatCommunityMediaUploadHost['uploadFile']>>[0]

function fixture(config: Partial<typeof buildConfig> = buildConfig, uploadUrl = `${buildConfig.uploadOrigin}/`) {
  const requests: CloudRequestV1[] = []
  const transfers: { options: Upload, aborted: boolean }[] = []
  const slots = new Map<string, { localImageId: string, imageId: string, uploaded: boolean }>()
  let slotId = 0
  let writeMode: 'save' | 'reject-images' | 'lost' | 'legacy-text' = 'save'
  let saved: unknown = null
  let completion: Promise<void> | undefined
  const now = () => 100
  const cloud = createWechatCloud({ enabled: true, env: buildConfig.cloudEnv }, {
    cloud: {
      init() {},
      async callFunction({ data: request }) {
        requests.push(structuredClone(request))
        const wrap = (result: unknown) => ({ result: { requestId: 'cloud-response', serverTimeMs: now(), ...result as object } })
        const ok = (data: unknown) => wrap({ ok: true, data })
        switch (request.op) {
          case 'identity.open':
            return ok({ sessionToken: 'session-1', nickname: '测速用户', canModerate: false, expiresAtMs: 1000 })
          case 'identity.session':
            return ok({ nickname: '测速用户', canModerate: false, expiresAtMs: 1000 })
          case 'community.reserveImages': {
            const { images: [{ localImageId }] } = request.input as { images: [{ localImageId: string }] }
            const slot = slots.get(localImageId) ?? { localImageId, imageId: `asset-${++slotId}`, uploaded: false }
            slots.set(localImageId, slot)
            return ok({ slots: [{
              ...slot,
              expiresAtMs: 1000,
              ...(!slot.uploaded
                ? {
                    uploadUrl,
                    formFields: { key: slot.imageId, acl: 'default', policy: 'policy', success_action_status: '204' },
                  }
                : {}),
            }] })
          }
          case 'community.completeImage': {
            await completion
            const { imageId } = request.input as { imageId: string }
            const slot = [...slots.values()].find(slot => slot.imageId === imageId)!
            slot.uploaded = true
            return ok({ imageId, state: 'ready', expiresAtMs: 1000 })
          }
          case 'community.cancelImages': {
            const { imageIds } = request.input as { imageIds: string[] }
            for (const slot of slots.values()) {
              if (imageIds.includes(slot.imageId)) {
                slots.delete(slot.localImageId)
              }
            }
            return ok({ cancelledImageIds: imageIds })
          }
          case 'community.submitPost': {
            const { imageIds } = request.input as PostSubmissionInput
            if (writeMode === 'reject-images' && imageIds.length) {
              return wrap({
                ok: false,
                error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'imageIds', reason: 'unsupported' }] },
              })
            }
            if (writeMode === 'lost') {
              throw new Error('提交未到达')
            }
            saved = writeMode === 'legacy-text' || !imageIds.length ? textResult : pending
            return ok(saved)
          }
          case 'community.draftStatus':
            return ok({ post: saved })
          case 'community.myPost':
            return ok({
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
  const createImages = createComposeImageFactory(runtime, {
    ...config,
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
    get writes() { return requests.filter(({ op }) => op === 'community.submitPost') },
    get communityRequests() { return requests.filter(({ op }) => op.startsWith('community.')) },
    submit: () => submission.submit(draft),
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
  const { uploadOrigin } = buildConfig
  for (const config of [
    {},
    { ...buildConfig, cloudEnv: ' ' },
    { ...buildConfig, imageOrigin: undefined },
    { ...buildConfig, imageOrigin: `${buildConfig.imageOrigin}/v1/community/image` },
    ...[
      undefined,
      '',
      `${uploadOrigin}.invalid`,
      uploadOrigin.replace('.myqcloud.com', '.myqcloud.invalid'),
      uploadOrigin.replace('https://', 'http://'),
      uploadOrigin.replace('https://', 'https://user:password@'),
      uploadOrigin.replace('-100000', ''),
      `${uploadOrigin}/`,
      `${uploadOrigin}/path`,
      `${uploadOrigin}?key=value`,
      `${uploadOrigin}#fragment`,
      `${uploadOrigin}:443`,
      `${uploadOrigin}:8443`,
      `${uploadOrigin}\n`,
    ].map(uploadOrigin => ({ ...buildConfig, uploadOrigin })),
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
  assert.equal(f.transfers[0].options.url, `${buildConfig.uploadOrigin}/`)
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

test('配置开启后仍拒绝其他 COS 桶的上传签发，不传文件也不提交帖子', async () => {
  const f = fixture(buildConfig, `${buildConfig.uploadOrigin.replace('compose-fixture-', 'other-bucket-')}/`)
  await f.selectOne()
  await f.login()
  assert.match(await f.submit(), /重试失败的图片/)
  assert.deepEqual(f.transfers, [])
  assert.deepEqual(f.writes, [])
})

test('替身后端明确拒绝配图时展示未开放提示，移除图片后只有重新确认才走文字流', async () => {
  const f = fixture()
  await f.selectOne()
  await f.login()
  f.setMode('reject-images')
  const rejected = f.submit()
  await setImmediate()
  f.transfers[0].options.success({ statusCode: 204 })
  assert.match(await rejected, /暂未开放带图发布/)
  assert.equal(f.draft.post, undefined)
  assert.equal(f.draft.attempt, undefined)
  assert.equal(f.writes.length, 1)
  f.media.remove(f.media.getSnapshot().images[0].localImageId)
  await setImmediate()
  assert.equal(f.communityRequests.at(-1)?.op, 'community.cancelImages')
  assert.equal(f.writes.length, 1)
  assert.equal(await f.submit(), '')
  assert.deepEqual((f.writes[1].input as PostSubmissionInput).imageIds, [])
  assert.equal(f.draft.post?.state, 'published')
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
  const frozen = f.drafts.unresolved('测速用户')!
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
