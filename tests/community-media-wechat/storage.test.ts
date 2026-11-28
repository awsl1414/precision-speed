import type { CommunityImageLease } from '../../src/features/community-media/contracts.ts'
import type { CommunityMediaCloudRequest, CommunityMediaUploadProgress } from '../../src/features/community-media/platform.ts'
import type { WechatCommunityMediaStorageOptions, WechatCommunityMediaUploadHost } from '../../src/platform/wechat/community-media.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定输入。
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCommunityMediaDraft } from '../../src/features/community-media/index.ts'
import { createWechatCommunityMediaStorage } from '../../src/platform/wechat/community-media.ts'

type Upload = NonNullable<WechatCommunityMediaUploadHost['uploadFile']>
type Listener = Parameters<ReturnType<Upload>['onProgressUpdate']>[0]
type PendingLease = Extract<CommunityImageLease, { uploaded: false }>

const origin = 'https://only-configured.invalid'
const context = { draftId: 'fixture-draft', sessionToken: 'fixture-session' }
const reservation = { localImageId: 'local-a', sizeBytes: 70, mime: 'image/png' } as const
const fields = { 'key': 'staging/random-asset', 'acl': 'default', 'policy': 'fixed-policy', 'q-signature': 'fixed-signature', 'success_action_status': '204' }
const offered = {
  localImageId: reservation.localImageId,
  imageId: 'image-a',
  expiresAtMs: 1000,
  uploaded: false,
  uploadUrl: `${origin}/`,
  formFields: fields,
} satisfies PendingLease

function deferred() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((finish) => {
    resolve = finish
  })
  return { promise, resolve }
}

function setup(options: WechatCommunityMediaStorageOptions = {}, synchronousStatus?: number) {
  const requests: { payload: CommunityMediaCloudRequest, aborted: number, respond: (data: unknown) => void }[] = []
  const uploads: {
    options: Parameters<Upload>[0]
    listener?: Listener
    aborted: number
    detached: number
  }[] = []
  const progress: CommunityMediaUploadProgress[] = []
  let now = 100
  let sequence = 0
  const host: WechatCommunityMediaUploadHost = {
    uploadFile(options) {
      const item: (typeof uploads)[number] = { options, aborted: 0, detached: 0 }
      uploads.push(item)
      if (synchronousStatus !== undefined) {
        options.success({ statusCode: synchronousStatus })
      }
      return {
        abort() {
          item.aborted++
          options.fail()
        },
        onProgressUpdate(listener) {
          item.listener = listener
        },
        offProgressUpdate(listener) {
          assert.equal(listener, item.listener)
          item.detached++
        },
      }
    },
  }
  const defaults: WechatCommunityMediaStorageOptions = {
    uploadOrigin: origin,
    request(payload) {
      const response = deferred()
      const item = {
        payload,
        aborted: 0,
        respond: (data: unknown) => response.resolve({ ok: true, requestId: 'transport-request', serverTimeMs: now, data }),
        abort: () => {
          item.aborted++
        },
      }
      requests.push(item)
      return { promise: response.promise, abort: item.abort }
    },
    createMutation: () => ({ requestId: `mutation-${++sequence}`, startedAtMs: now }),
    now: () => now,
    onProgress: event => progress.push(event),
  }
  const storage = createWechatCommunityMediaStorage({ ...defaults, ...options }, host)
  return {
    storage,
    requests,
    uploads,
    progress,
    setTime(time: number) {
      now = time
    },
  }
}

test('私有上传传递固定表单，HTTP 204 后才允许原会话确认', async () => {
  const { storage, requests, uploads, progress } = setup()
  const pending = storage.reserve(context, reservation)
  assert.deepEqual(requests[0].payload, {
    v: 1,
    op: 'community.reserveImages',
    sessionToken: context.sessionToken,
    mutation: { requestId: 'mutation-1', startedAtMs: 100 },
    input: { draftId: context.draftId, images: [reservation] },
  })
  const serverFields = { ...fields }
  requests[0].respond({ slots: [{ ...offered, formFields: serverFields }] })
  const lease = await pending.promise
  assert.equal(lease.uploaded, false)
  serverFields.key = 'substituted-staging-key'
  await assert.rejects(storage.upload({ ...lease }, 'wxfile://tmp_image').promise, { reason: 'invalid-request' })
  await assert.rejects(storage.upload(lease, 'https://outside.invalid/image').promise, { reason: 'invalid-request' })
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })

  const transfer = storage.upload(lease, 'wxfile://tmp_image')
  const [upload] = uploads
  const { url, filePath, name, formData } = upload.options
  assert.deepEqual({ url, filePath, name, formData }, { url: `${origin}/`, filePath: 'wxfile://tmp_image', name: 'file', formData: fields })
  assert.notEqual(formData, serverFields)
  upload.listener!({ progress: 60, totalBytesSent: 120, totalBytesExpectedToSend: 200 })
  upload.listener!({ progress: 50, totalBytesSent: 100, totalBytesExpectedToSend: 200 })
  upload.listener!({ progress: 60, totalBytesSent: 120, totalBytesExpectedToSend: 200 })
  upload.listener!({ progress: 100, totalBytesSent: 200, totalBytesExpectedToSend: 200 })
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })
  assert.equal(requests.length, 1)
  upload.options.success({ statusCode: 204 })
  upload.options.fail()
  await transfer.promise
  transfer.abort()
  assert.equal(upload.aborted, 0)
  assert.equal(upload.detached, 1)
  assert.deepEqual(progress, [
    { localImageId: 'local-a', imageId: 'image-a', percent: 60, bytesSent: 120, bytesExpected: 200 },
    { localImageId: 'local-a', imageId: 'image-a', percent: 100, bytesSent: 200, bytesExpected: 200 },
  ])

  await assert.rejects(storage.complete({ ...context, sessionToken: 'other-session' }, lease.imageId).promise, { reason: 'upload-unconfirmed' })
  const completed = storage.complete(context, lease.imageId)
  assert.deepEqual(requests[1].payload, {
    v: 1,
    op: 'community.completeImage',
    sessionToken: context.sessionToken,
    mutation: { requestId: 'mutation-2', startedAtMs: 100 },
    input: { draftId: context.draftId, imageId: 'image-a' },
  })
  const ready = { imageId: 'image-a', state: 'ready', expiresAtMs: 2000 }
  requests[1].respond(ready)
  assert.deepEqual(await completed.promise, ready)
})

test('微信在返回任务前同步完成时，迟到回调和中止不改变结果', async () => {
  const { storage, requests, uploads, progress } = setup({}, 204)
  const reserve = storage.reserve(context, reservation)
  requests[0].respond({ slots: [offered] })
  const lease = await reserve.promise
  assert.equal(lease.uploaded, false)
  const transfer = storage.upload(lease, 'wxfile://tmp_image')
  transfer.abort()
  uploads[0].options.fail()
  await transfer.promise
  assert.deepEqual([uploads[0].aborted, uploads[0].detached, uploads[0].listener], [0, 0, undefined])
  assert.deepEqual(progress, [])
})

test('缺少媒体路由或认证 origin 时，所有入口保持关闭', async () => {
  for (const options of [
    { request: undefined },
    { createMutation: undefined },
    { uploadOrigin: undefined },
    { uploadOrigin: 'http://only-configured.invalid' },
    { uploadOrigin: `${origin}/` },
    { uploadOrigin: `${origin}\n` },
    { uploadOrigin: 'https://fake.invalid@only-configured.invalid' },
  ]) {
    const { storage, requests, uploads } = setup(options)
    await assert.rejects(storage.reserve(context, reservation).promise, { reason: 'not-configured' })
    await assert.rejects(storage.upload(offered, 'wxfile://tmp_image').promise, { reason: 'not-configured' })
    await assert.rejects(storage.complete(context, 'image-a').promise, { reason: 'not-configured' })
    assert.deepEqual(requests, [])
    assert.deepEqual(uploads, [])
  }
})

test('拒绝越界上传地址、重定向表单及过期预留，复用已封存槽位', async () => {
  const { storage, requests, uploads, setTime } = setup()
  for (const uploadUrl of [
    'http://only-configured.invalid/',
    'https://only-configured.invalid.attacker.invalid/',
    'https://only-configured.invalid@outside.invalid/',
    `${origin}//outside.invalid`,
    `${origin}/?next=outside.invalid`,
    `${origin}:443/`,
    `${origin}/prefix`,
  ]) {
    const reserve = storage.reserve(context, reservation)
    requests.at(-1)!.respond({ slots: [{ ...offered, uploadUrl }] })
    await assert.rejects(reserve.promise, { reason: 'invalid-endpoint' })
  }
  for (const formFields of [
    { ...fields, success_action_redirect: 'https://outside.invalid/' },
    { ...fields, success_action_status: '200' },
    { ...fields, acl: 'public-read' },
    { ...fields, 'x-cos-acl': 'public-read' },
    { ...fields, file: 'override' },
    { ...fields, Key: 'override' },
  ]) {
    const reserve = storage.reserve(context, reservation)
    requests.at(-1)!.respond({ slots: [{ ...offered, formFields }] })
    await assert.rejects(reserve.promise, { reason: 'invalid-response' })
  }

  const reusable = { imageId: offered.imageId, localImageId: offered.localImageId, expiresAtMs: offered.expiresAtMs, uploaded: true }
  const reserveReady = storage.reserve(context, reservation)
  requests.at(-1)!.respond({ slots: [reusable] })
  assert.deepEqual(await reserveReady.promise, reusable)

  const reserve = storage.reserve(context, reservation)
  requests.at(-1)!.respond({ slots: [offered] })
  const lease = await reserve.promise
  assert.equal(lease.uploaded, false)
  setTime(offered.expiresAtMs)
  await assert.rejects(storage.upload(lease, 'wxfile://tmp_image').promise, { reason: 'invalid-request' })
  assert.deepEqual(uploads, [])
})

test('取消云请求和上传后忽略迟到进度、204 与确认回执', async () => {
  const { storage, requests, uploads, progress } = setup()
  const cancelledReserve = storage.reserve(context, reservation)
  cancelledReserve.abort()
  cancelledReserve.abort()
  requests[0].respond({ slots: [offered] })
  await assert.rejects(cancelledReserve.promise, { reason: 'aborted' })
  assert.equal(requests[0].aborted, 1)

  const reserve = storage.reserve(context, reservation)
  requests[1].respond({ slots: [offered] })
  const lease = await reserve.promise
  assert.equal(lease.uploaded, false)
  const cancelledUpload = storage.upload(lease, 'wxfile://tmp_image')
  cancelledUpload.abort()
  cancelledUpload.abort()
  uploads[0].listener!({ progress: 40, totalBytesSent: 100, totalBytesExpectedToSend: 250 })
  uploads[0].options.success({ statusCode: 204 })
  await assert.rejects(cancelledUpload.promise, { reason: 'aborted' })
  assert.deepEqual(progress, [])
  assert.deepEqual([uploads[0].aborted, uploads[0].detached], [1, 1])
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })

  const wrongStatus = storage.upload(lease, 'wxfile://tmp_image')
  uploads[1].options.success({ statusCode: 200 })
  await assert.rejects(wrongStatus.promise, { reason: 'unexpected-status' })
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })

  const retry = storage.upload(lease, 'wxfile://tmp_image')
  uploads[2].options.success({ statusCode: 204 })
  await retry.promise
  const confirmation = storage.complete(context, lease.imageId)
  confirmation.abort()
  const ready = { imageId: lease.imageId, state: 'ready', expiresAtMs: 2000 }
  requests[2].respond(ready)
  await assert.rejects(confirmation.promise, { reason: 'aborted' })
  assert.equal(requests[2].aborted, 1)
  const confirmAgain = storage.complete(context, lease.imageId)
  requests[3].respond(ready)
  assert.deepEqual(await confirmAgain.promise, ready)
})

test('草稿取消后保持本机图片，重试直到确认完成才交接图片 ID', async () => {
  const { storage, requests, uploads } = setup()
  const credential = { sessionToken: context.sessionToken, expiresAtMs: 10_000 }
  const draft = createCommunityMediaDraft({
    draftId: context.draftId,
    createLocalImageId: () => offered.localImageId,
    now: () => 100,
    currentCredential: () => credential,
    media: {
      choose: async () => ({ status: 'selected', paths: ['wxfile://tmp_image'] }),
      inspect: async () => ({ status: 'readable', sizeBytes: 70, format: 'png', animated: false }),
    },
    storage,
  })
  await draft.select('album')
  const handoff: (readonly string[])[] = []
  const login = { status: 'ready', credential } as const
  const first = draft.confirmUpload(login, ids => handoff.push(ids))
  await setImmediate()
  requests[0].respond({ slots: [offered] })
  await setImmediate()
  assert.equal(draft.cancelUpload(), true)
  uploads[0].options.success({ statusCode: 204 })
  assert.deepEqual(await first, { status: 'cancelled' })
  assert.equal(draft.getSnapshot().images[0].status, 'local')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].payload.op, 'community.cancelImages')
  assert.deepEqual(requests[1].payload.input, { draftId: context.draftId, imageIds: [offered.imageId] })
  assert.deepEqual(handoff, [])

  const retry = draft.confirmUpload(login, ids => handoff.push(ids))
  await setImmediate()
  assert.equal(requests.length, 2)
  requests[1].respond({ cancelledImageIds: [offered.imageId] })
  await setImmediate()
  const replacement = { ...offered, imageId: 'image-replacement' }
  requests[2].respond({ slots: [replacement] })
  await setImmediate()
  uploads[1].options.success({ statusCode: 204 })
  await setImmediate()
  assert.equal(draft.getSnapshot().uploadedCount, 0)
  assert.deepEqual(handoff, [])
  requests[3].respond({ imageId: replacement.imageId, state: 'ready', expiresAtMs: 2000 })
  assert.deepEqual(await retry, { status: 'ready', imageIds: [replacement.imageId] })
  assert.equal(draft.getSnapshot().uploadedCount, 1)
  assert.deepEqual(handoff, [[replacement.imageId]])
})
