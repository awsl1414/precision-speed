import type { CommunityImageLease } from '../../src/features/community-media/contracts.ts'
import type { HubMediaHttpRequest, HubMediaSend } from '../../src/features/community-media/platform.ts'
import type { WechatCommunityMediaStorageOptions, WechatCommunityMediaUploadHost } from '../../src/platform/wechat/community-media.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { communityMediaPath, communityMediaRoutes } from '../../src/features/community-media/hub-media-contract.ts'
import { createCommunityMediaDraft } from '../../src/features/community-media/index.ts'
import { createWechatCommunityMediaStorage } from '../../src/platform/wechat/community-media.ts'

type Upload = NonNullable<WechatCommunityMediaUploadHost['uploadFile']>
type Listener = Parameters<ReturnType<Upload>['onProgressUpdate']>[0]
type PendingLease = Extract<CommunityImageLease, { uploaded: false }>

// 可信目标由装配层固定：origin 只含 HTTPS 源，appPath 是 `/api/v1/apps/{app}`。
const target = { origin: 'https://hub.example', appPath: '/api/v1/apps/precision-speed' }
const context = { draftId: 'fixture-draft', sessionToken: 'fixture-session' }
const reservation = { localImageId: 'local-a', sizeBytes: 70, mime: 'image/png' } as const
// Hub 在 `ReservedSlot.uploadUrl` 里签发的是**含应用根**的私有上传入口
// （`/api/v1/apps/{app}/platform/files/{uploadId}`），不是裸 `/platform/files/...`。
const uploadPath = '/api/v1/apps/precision-speed/platform/files/01890f2c-0000-4000-8000-000000000001'
const fields = { uploadGrant: 'grant-1' }
const offered = {
  localImageId: reservation.localImageId,
  imageId: 'image-a',
  expiresAtMs: 1000,
  uploaded: false,
  uploadUrl: uploadPath,
  formFields: fields,
} satisfies PendingLease

function deferred() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((finish) => {
    resolve = finish
  })
  return { promise, resolve }
}

interface Sent {
  request: HubMediaHttpRequest
  aborted: number
  respond: (status: number, body?: unknown) => void
}

function setup(options: WechatCommunityMediaStorageOptions = {}, synchronousStatus?: number) {
  const sent: Sent[] = []
  const uploads: {
    options: Parameters<Upload>[0]
    listener?: Listener
    aborted: number
    detached: number
  }[] = []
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
  const send: HubMediaSend = (request) => {
    const response = deferred()
    const item: Sent = {
      request,
      aborted: 0,
      respond: (status, body) => response.resolve({ status, ...(body === undefined ? {} : { body }) }),
    }
    sent.push(item)
    return {
      promise: response.promise as ReturnType<HubMediaSend>['promise'],
      abort: () => {
        item.aborted++
      },
    }
  }
  // 字节上传不走 `send`（宿主直接发请求），授权头由装配层单独交给上传 API。
  const egress = { Authorization: 'Bearer fixture-token' }
  const defaults: WechatCommunityMediaStorageOptions = {
    target,
    send,
    authorization: () => egress,
    createActionKey: () => `action-${++sequence}`,
    now: () => now,
  }
  const storage = createWechatCommunityMediaStorage({ ...defaults, ...options }, host)
  return {
    storage,
    sent,
    uploads,
    setTime(time: number) {
      now = time
    },
  }
}

test('预留 → 写字节到签发地址 → 完成三步都走 Hub，动作头齐全', async () => {
  const { storage, sent, uploads } = setup()
  const pending = storage.reserve(context, reservation)
  assert.deepEqual(sent[0].request, {
    // 会话内核按社区根相对路径白名单校验，请求带完整前缀。
    path: communityMediaPath(communityMediaRoutes.imageReserve(context.draftId)),
    method: 'POST',
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'action-1',
    },
    body: { images: [reservation] },
  })
  sent[0].respond(200, { slots: [{ ...offered, formFields: fields }] })
  const lease = await pending.promise
  assert.equal(lease.uploaded, false)
  assert.equal(lease.uploaded === false && lease.uploadUrl, uploadPath)
  // 未上传前不能声称封存。
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })

  const transfer = storage.upload(lease, 'wxfile://tmp_image')
  const [upload] = uploads
  const { url, filePath, name, formData, header } = upload.options
  // 传图是唯一覆盖默认网络超时的路径：Hub 给精确上传 60 秒、单图上限 20 MiB，
  // 用默认的 31 秒会把今天能传完的图片截在本地。取值见 `HUB_UPLOAD_TIMEOUT_MS`。
  assert.equal(upload.options.timeout, 61_000)
  assert.deepEqual({ url, filePath, name, formData, header }, {
    // 上传地址是应用根相对路径，只与可信 origin 拼接，不改写路径。
    url: `${target.origin}${uploadPath}`,
    filePath: 'wxfile://tmp_image',
    name: 'file',
    formData: fields,
    // 宿主上传 API 不经过会话内核，必须自带 Authorization，否则 Hub 回 401。
    header: { Authorization: 'Bearer fixture-token' },
  })
  assert.equal(upload.listener, undefined)
  await assert.rejects(storage.complete(context, lease.imageId).promise, { reason: 'upload-unconfirmed' })
  assert.equal(sent.length, 1)
  upload.options.success({ statusCode: 204 })
  await transfer.promise

  await assert.rejects(storage.complete({ ...context, sessionToken: 'other-session' }, lease.imageId).promise, { reason: 'upload-unconfirmed' })
  const completed = storage.complete(context, lease.imageId)
  assert.deepEqual(sent[1].request, {
    path: communityMediaPath(communityMediaRoutes.imageComplete(context.draftId, lease.imageId)),
    method: 'PUT',
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
    },
    // 合同要求正文必须是 `{}`；路径上的 imageId 即幂等键。
    body: {},
  })
  const ready = { imageId: lease.imageId, state: 'ready', expiresAtMs: 2000 }
  sent[1].respond(200, ready)
  assert.deepEqual(await completed.promise, ready)
})

test('取消预留按单图 DELETE 回传服务端实际关闭的集合', async () => {
  const { storage, sent } = setup()
  const reserve = storage.reserve(context, reservation)
  sent[0].respond(200, { slots: [offered] })
  await reserve.promise

  const cancelled = storage.cancel(context, ['image-a'])
  assert.deepEqual(sent[1].request, {
    path: communityMediaPath(communityMediaRoutes.imageCancel(context.draftId, 'image-a')),
    method: 'DELETE',
    headers: { 'Cache-Control': 'no-store' },
  })
  sent[1].respond(200, { cancelledImageIds: ['image-a'] })
  assert.deepEqual(await cancelled.promise, { cancelledImageIds: ['image-a'] })

  // 被占用或异主槽位不会被静默跳过：服务端整单 409，客户端按冲突归因。
  const blocked = storage.cancel(context, ['image-a'])
  sent[2].respond(409, { code: 'conflict', message: '占用中', details: null })
  await assert.rejects(blocked.promise, { reason: 'conflict' })

  // 槽位截止已过时按 `upload_expired` 归因，提示重新预留。
  const expired = storage.cancel(context, ['image-a'])
  sent[3].respond(409, { code: 'upload_expired', message: '已过期', details: null })
  await assert.rejects(expired.promise, { reason: 'expired' })
})

test('缺少可信目标或会话出口时，所有入口保持关闭', async () => {
  for (const options of [
    { send: undefined },
    { createActionKey: undefined },
    { target: undefined },
    { target: { origin: 'http://hub.example', appPath: target.appPath } },
    { target: { origin: 'https://hub.example\n', appPath: target.appPath } },
    { target: { origin: 'https://hub.example', appPath: '' } },
  ]) {
    const { storage, sent, uploads } = setup(options)
    await assert.rejects(storage.reserve(context, reservation).promise, { reason: 'not-configured' })
    await assert.rejects(storage.upload(offered, 'wxfile://tmp_image').promise, { reason: 'not-configured' })
    await assert.rejects(storage.complete(context, 'image-a').promise, { reason: 'not-configured' })
    await assert.rejects(storage.cancel(context, ['image-a']).promise, { reason: 'not-configured' })
    assert.deepEqual(sent, [])
    assert.deepEqual(uploads, [])
  }
})

test('拒绝越界的签发地址与表单，过期预留不得再写字节', async () => {
  const { storage, sent, uploads, setTime } = setup()
  for (const uploadUrl of [
    `https://outside.invalid${uploadPath}`,
    `${uploadPath}?next=outside.invalid`,
    `${uploadPath}#fragment`,
    '/v1/community/upload',
    // 裸 `/platform/files/...` 少了应用根：Hub 不会签发这种形态，接受它等于放宽到任意应用。
    '/platform/files/01890f2c-0000-4000-8000-000000000001',
    // 跨应用地址必须拒绝，否则配图会被写到别的应用。
    '/api/v1/apps/other-app/platform/files/01890f2c-0000-4000-8000-000000000001',
    // 前缀之后多出路径段可绕过应用根判定。
    `${uploadPath}/../other-app/platform/files/01890f2c-0000-4000-8000-000000000001`,
  ]) {
    const reserve = storage.reserve(context, reservation)
    sent.at(-1)!.respond(200, { slots: [{ ...offered, uploadUrl }] })
    await assert.rejects(reserve.promise, { reason: 'invalid-response' })
  }
  for (const formFields of [
    { ...fields, file: 'override' },
    { ...fields, 'bad key': 'x' },
    { ...fields, uploadGrant: 3 },
    {},
  ]) {
    const reserve = storage.reserve(context, reservation)
    sent.at(-1)!.respond(200, { slots: [{ ...offered, formFields }] })
    await assert.rejects(reserve.promise, { reason: 'invalid-response' })
  }
  // 已封存的槽只能复用：再带表单或地址就是协议违约。
  const duplicated = storage.reserve(context, reservation)
  sent.at(-1)!.respond(200, { slots: [{ ...offered, uploaded: true }] })
  await assert.rejects(duplicated.promise, { reason: 'invalid-response' })

  const reusable = { localImageId: offered.localImageId, imageId: offered.imageId, expiresAtMs: offered.expiresAtMs, uploaded: true }
  const reserveReady = storage.reserve(context, reservation)
  sent.at(-1)!.respond(200, { slots: [reusable] })
  assert.deepEqual(await reserveReady.promise, reusable)

  const pending = storage.reserve(context, reservation)
  sent.at(-1)!.respond(200, { slots: [offered] })
  const lease = await pending.promise
  assert.equal(lease.uploaded, false)
  setTime(offered.expiresAtMs)
  await assert.rejects(storage.upload(lease, 'wxfile://tmp_image').promise, { reason: 'invalid-request' })
  assert.deepEqual(uploads, [])
})

test('取消预留和上传后忽略迟到进度、204 与完成回执', async () => {
  const { storage, sent, uploads } = setup()
  const cancelledReserve = storage.reserve(context, reservation)
  cancelledReserve.abort()
  cancelledReserve.abort()
  sent[0].respond(200, { slots: [offered] })
  await assert.rejects(cancelledReserve.promise, { reason: 'aborted' })
  assert.equal(sent[0].aborted, 1)

  const reserve = storage.reserve(context, reservation)
  sent[1].respond(200, { slots: [offered] })
  const lease = await reserve.promise
  assert.equal(lease.uploaded, false)
  const cancelledUpload = storage.upload(lease, 'wxfile://tmp_image')
  cancelledUpload.abort()
  cancelledUpload.abort()
  uploads[0].options.success({ statusCode: 204 })
  await assert.rejects(cancelledUpload.promise, { reason: 'aborted' })
  // 未订阅进度时没有需要摘下的监听器；中止只发生一次。
  assert.deepEqual([uploads[0].aborted, uploads[0].detached], [1, 0])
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
  sent[2].respond(200, { imageId: lease.imageId, state: 'ready', expiresAtMs: 2000 })
  await assert.rejects(confirmation.promise, { reason: 'aborted' })
  assert.equal(sent[2].aborted, 1)
  const confirmAgain = storage.complete(context, lease.imageId)
  sent[3].respond(200, { imageId: lease.imageId, state: 'ready', expiresAtMs: 2000 })
  assert.deepEqual(await confirmAgain.promise, { imageId: lease.imageId, state: 'ready', expiresAtMs: 2000 })
})

test('草稿取消后保持本机图片，重试直到确认完成才交接图片 ID', async () => {
  const { storage, sent, uploads } = setup()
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
  sent[0].respond(200, { slots: [offered] })
  await setImmediate()
  assert.equal(draft.cancelUpload(), true)
  uploads[0].options.success({ statusCode: 204 })
  assert.deepEqual(await first, { status: 'cancelled' })
  assert.equal(draft.getSnapshot().images[0].status, 'local')
  assert.equal(sent.length, 2)
  assert.equal(sent[1].request.path, communityMediaPath(communityMediaRoutes.imageCancel(context.draftId, offered.imageId)))
  assert.equal(sent[1].request.method, 'DELETE')
  assert.deepEqual(handoff, [])

  const retry = draft.confirmUpload(login, ids => handoff.push(ids))
  await setImmediate()
  assert.equal(sent.length, 2)
  sent[1].respond(200, { cancelledImageIds: [offered.imageId] })
  await setImmediate()
  const replacement = { ...offered, imageId: 'image-replacement' }
  // 服务端确认关闭后，重新预留同一本地图必须携带 `replacesImageId` 指明确切旧槽。
  assert.deepEqual(sent[2].request.body, {
    images: [{ ...reservation, replacesImageId: offered.imageId }],
  })
  sent[2].respond(200, { slots: [replacement] })
  await setImmediate()
  uploads[1].options.success({ statusCode: 204 })
  await setImmediate()
  assert.equal(draft.getSnapshot().uploadedCount, 0)
  assert.deepEqual(handoff, [])
  sent[3].respond(200, { imageId: replacement.imageId, state: 'ready', expiresAtMs: 2000 })
  assert.deepEqual(await retry, { status: 'ready', imageIds: [replacement.imageId] })
  assert.equal(draft.getSnapshot().uploadedCount, 1)
  assert.deepEqual(handoff, [[replacement.imageId]])
})

test('没有会话授权头时字节上传不匿名发送，按未授权失败', async () => {
  // Hub 的私有上传入口要求 sessionBearer；匿名发只会换回 401 并浪费一次传输，
  // 所以本地就按未授权失败交回页面，让用户去登录。
  const { storage, sent, uploads } = setup({ authorization: () => undefined })
  const reserve = storage.reserve(context, reservation)
  sent[0].respond(200, { slots: [{ ...offered, formFields: fields }] })
  const lease = await reserve.promise
  const upload = storage.upload(lease, 'wxfile://tmp_image')
  await assert.rejects(upload.promise, { reason: 'auth-required' })
  assert.equal(uploads.length, 0, '没有授权头时不应发起宿主上传')
})

test('预留首次签发返回 201 视为成功，不能当失败丢掉槽位', async () => {
  // 契约里预留有两个成功码：首签 201、同键重放 200。只认 200 会把「服务端已经落库并
  // 签发槽位」当成失败，页面显示「上传失败」而 Hub 侧看到 201——正是用户遇到的现象。
  const { storage, sent, uploads } = setup()
  const pending = storage.reserve(context, reservation)
  sent[0].respond(201, { slots: [{ ...offered, formFields: fields }] })
  const lease = await pending.promise
  assert.equal(lease.uploaded, false)
  const upload = storage.upload(lease, 'wxfile://tmp_image')
  assert.equal(uploads.length, 1)
  uploads[0]!.options.success({ statusCode: 204 })
  await upload.promise
})
