import type {
  CommunityImageCancellation,
  CommunityImageLease,
  CommunityMediaContext,
  CommunityMediaRequest,
  CommunityMediaStorage,
} from '../../features/community-media/contracts.ts'
import type { CommunityImageCompletion, CommunityImageSlot, HubMediaTarget } from '../../features/community-media/hub-media-contract.ts'
import type { CommunityMediaUploadProgress, HubMediaSend } from '../../features/community-media/platform.ts'
import { communityMediaPath, communityMediaRoutes, privateUploadsPrefix, readCancelledImages, readImageCompletion, readImageSlots } from '../../features/community-media/hub-media-contract.ts'
import { COMMUNITY_MAX_IMAGE_BYTES, COMMUNITY_MAX_IMAGES } from '../../features/community-media/selection.ts'
import { readHttpsOrigin } from '../hub/origin.ts'
import { isWechatLocalMediaPath } from './community-media-source.ts'
import { HUB_UPLOAD_TIMEOUT_MS } from './hub-timeout.ts'

export { createWechatCommunityMediaSource } from './community-media-source.ts'
export type { WechatCommunityMediaSourceHost } from './community-media-source.ts'

type PendingLease = Extract<CommunityImageLease, { uploaded: false }>
type UploadProgress = WechatMiniprogram.UploadTaskOnProgressUpdateListenerResult
type ProgressListener = (progress: UploadProgress) => void
type ErrorReason = 'not-configured' | 'invalid-request' | 'invalid-response'
  | 'invalid-endpoint' | 'upload-unconfirmed' | 'transport' | 'unexpected-status' | 'aborted'
  | 'conflict' | 'expired' | 'auth-required'

export interface WechatCommunityMediaUploadHost {
  uploadFile?: (options: {
    url: string
    filePath: string
    name: 'file'
    formData: Readonly<Record<string, string>>
    /** 显式上传预算；不传就落到宿主自己的默认值（见 `hub-timeout.ts` 的 `HUB_UPLOAD_TIMEOUT_MS`）。 */
    timeout: number
    success: (result: { statusCode: number }) => void
    fail: () => void
  }) => {
    abort: () => void
    onProgressUpdate: (listener: ProgressListener) => void
    offProgressUpdate?: (listener: ProgressListener) => void
  }
}

export interface WechatCommunityMediaStorageOptions {
  /** 可信 Hub 目标；缺任一项则整体关闭。 */
  readonly target?: HubMediaTarget
  readonly send?: HubMediaSend
  readonly createActionKey?: () => string | undefined
  readonly now?: () => number
  readonly onProgress?: (progress: CommunityMediaUploadProgress) => void
}

export class WechatCommunityMediaError extends Error {
  readonly reason: ErrorReason

  constructor(reason: ErrorReason) {
    super(reason)
    this.name = 'WechatCommunityMediaError'
    this.reason = reason
  }
}

interface PendingRequest<T> {
  active: () => boolean
  resolve: (value: T) => void
  reject: (reason: ErrorReason) => void
}

interface HostTask {
  abort: () => void
  dispose?: () => void
}

interface UploadAuthorization {
  readonly context: CommunityMediaContext
  readonly lease: PendingLease
  transferring: boolean
}

function safely(action?: () => void): void {
  try {
    action?.()
  }
  catch {
    // 宿主任务清理及视图回调的异常不能改变已确定的请求结果。
  }
}

function openRequest<T>(start: (request: PendingRequest<T>) => HostTask | void): CommunityMediaRequest<T> {
  let pending = true
  let task: HostTask | void
  function settle(action: () => void): void {
    if (pending) {
      pending = false
      action()
      safely(task?.dispose)
    }
  }
  let reject!: PendingRequest<T>['reject']
  const promise = new Promise<T>((resolve, fail) => {
    reject = reason => settle(() => fail(new WechatCommunityMediaError(reason)))
    try {
      task = start({ active: () => pending, resolve: value => settle(() => resolve(value)), reject })
      if (!pending) {
        // 部分宿主在返回任务前就同步执行终态回调，句柄只能在此时清理。
        safely(task?.dispose)
      }
    }
    catch (error) {
      reject(error instanceof WechatCommunityMediaError ? error.reason : 'transport')
    }
  })
  return {
    promise,
    abort() {
      if (pending) {
        reject('aborted')
        safely(task?.abort)
      }
    },
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 4xx/5xx 按合同码归因：过期与冲突要能与普通失败区分，否则前端只能笼统重试。 */
function rejectStatus({ status, body }: { status: number, body?: unknown }): ErrorReason {
  const code = typeof body === 'object' && body !== null && 'code' in body ? (body as { code?: unknown }).code : undefined
  if (status === 401) {
    return 'auth-required'
  }
  if (status === 409) {
    return code === 'upload_expired' ? 'expired' : 'conflict'
  }
  if (status === 413 || status === 415 || status === 422) {
    return 'invalid-request'
  }
  if (status === 400) {
    return 'invalid-request'
  }
  return 'transport'
}

export function createWechatCommunityMediaStorage(
  options: WechatCommunityMediaStorageOptions = {},
  host: WechatCommunityMediaUploadHost | undefined = typeof wx === 'undefined' ? undefined : wx,
): CommunityMediaStorage {
  const { send, createActionKey, now = Date.now, onProgress } = options
  // 目标主机复用唯一的 HTTPS 源解析：拿到规范化源才拼上传地址，同时消掉末尾斜杠等写法差异。
  const origin = readHttpsOrigin(options.target?.origin)
  const appPath = options.target?.appPath
  const uploadFile = host?.uploadFile
  const leases = new WeakMap<PendingLease, UploadAuthorization>()
  const receipts = new Map<string, UploadAuthorization>()

  function configured(): boolean {
    return !!origin && !!appPath && !!send && !!uploadFile && !!createActionKey
  }
  // 合同要求键为 1–128 个无空白可打印 ASCII 字符（U+0021–U+007E）。
  const ACTION_KEY = /^[\u0021-\u007E]{1,128}$/

  function action(): { readonly key: string, readonly startedAtMs: number } {
    const key = createActionKey?.()
    const startedAtMs = now()
    if (!key || !ACTION_KEY.test(key) || !isByteCount(startedAtMs)) {
      throw new WechatCommunityMediaError('not-configured')
    }
    return { key, startedAtMs }
  }

  function postHeaders(): Readonly<Record<string, string>> {
    // POST（预留、图票）必须带动作键；PUT/DELETE 用路径上的 imageId 作幂等键。
    const { key } = action()
    return Object.freeze({
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    })
  }

  function jsonHeaders(): Readonly<Record<string, string>> {
    return Object.freeze({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
  }

  function noBodyHeaders(): Readonly<Record<string, string>> {
    return Object.freeze({ 'Cache-Control': 'no-store' })
  }

  function contextOf(context: CommunityMediaContext): Record<string, unknown> {
    if (!isText(context.draftId) || !context.draftId.trim() || context.draftId.trim() !== context.draftId) {
      throw new WechatCommunityMediaError('invalid-request')
    }
    if (context.expectedRevision !== undefined && (!isByteCount(context.expectedRevision) || context.expectedRevision < 1)) {
      throw new WechatCommunityMediaError('invalid-request')
    }
    return context.expectedRevision === undefined ? {} : { expectedRevision: context.expectedRevision }
  }

  function collectExpiredReceipts(): void {
    for (const [imageId, { lease }] of receipts) {
      if (lease.expiresAtMs <= now()) {
        receipts.delete(imageId)
      }
    }
  }

  /**
   * 发出一次写入并按合同校验回包。回包缺失、多字段或形状不符都按协议异常处理，
   * 不把「少一张也算成功」的情况当作可交接。
   */
  function write<T>(pending: PendingRequest<T>, request: Parameters<HubMediaSend>[0], status: number, read: (body: unknown) => T | undefined): HostTask {
    const task = send!(request)
    void task.promise.then((response) => {
      if (!pending.active()) {
        return
      }
      if (response.status !== status) {
        pending.reject(rejectStatus(response))
        return
      }
      const value = read(response.body)
      if (value === undefined) {
        pending.reject('invalid-response')
        return
      }
      pending.resolve(value)
    }).catch((error: unknown) => pending.reject(error instanceof WechatCommunityMediaError ? error.reason : 'transport'))
    return { abort: () => task.abort() }
  }

  return {
    reserve(context, image) {
      return openRequest<CommunityImageLease>((pending) => {
        if (!configured()) {
          throw new WechatCommunityMediaError('not-configured')
        }
        const extra = contextOf(context)
        const { localImageId, sizeBytes, mime, replacesImageId } = image
        if (!isText(localImageId) || localImageId.trim() !== localImageId || !isByteCount(sizeBytes)
          || sizeBytes < 1 || sizeBytes > COMMUNITY_MAX_IMAGE_BYTES
          || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)
          || (replacesImageId !== undefined && (!isText(replacesImageId) || !/^[\w-]{1,128}$/.test(replacesImageId)))) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        collectExpiredReceipts()
        const { draftId } = context
        const input = {
          images: [{ localImageId, sizeBytes, mime, ...(replacesImageId === undefined ? {} : { replacesImageId }) }],
          ...extra,
        }
        return write(pending, {
          path: communityMediaPath(communityMediaRoutes.imageReserve(draftId)),
          method: 'POST',
          headers: postHeaders(),
          body: input,
        }, 200, (body) => {
          const slots = readImageSlots(body, [image], now())
          const slot = slots[0]
          if (!slot) {
            return
          }
          const lease: CommunityImageLease = slot.uploaded
            ? { localImageId, imageId: slot.imageId, expiresAtMs: slot.expiresAtMs, uploaded: true }
            : {
                localImageId,
                imageId: slot.imageId,
                expiresAtMs: slot.expiresAtMs,
                uploaded: false,
                uploadUrl: slot.uploadUrl!,
                formFields: slot.formFields!,
              }
          if (!lease.uploaded) {
            leases.set(lease, { context: { draftId, sessionToken: context.sessionToken }, lease, transferring: false })
          }
          return lease
        })
      })
    },
    upload(lease, path) {
      return openRequest<void>((pending) => {
        if (!configured()) {
          throw new WechatCommunityMediaError('not-configured')
        }
        const authorization = leases.get(lease)
        if (!authorization || authorization.transferring || lease.expiresAtMs <= now() || !isWechatLocalMediaPath(path)) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        // 上传地址由 Hub 签发且只含应用根相对的私有入口；客户端只拼可信 origin，不改写路径。
        if (!lease.uploadUrl.startsWith(privateUploadsPrefix)
          || lease.uploadUrl.includes('?') || lease.uploadUrl.includes('#') || lease.uploadUrl.includes('//')) {
          throw new WechatCommunityMediaError('invalid-endpoint')
        }
        authorization.transferring = true
        const { localImageId, imageId, formFields } = lease
        if (!origin || !uploadFile) {
          throw new WechatCommunityMediaError('not-configured')
        }
        let percent = -1
        let bytesSent = -1
        const progress: ProgressListener = (event) => {
          if (pending.active() && event && isByteCount(event.progress) && event.progress <= 100 && event.progress >= percent
            && isByteCount(event.totalBytesSent) && event.totalBytesSent >= bytesSent && isByteCount(event.totalBytesExpectedToSend)
            && (event.progress !== percent || event.totalBytesSent !== bytesSent)) {
            percent = event.progress
            bytesSent = event.totalBytesSent
            safely(() => onProgress?.({ localImageId, imageId, percent, bytesSent, bytesExpected: event.totalBytesExpectedToSend }))
          }
        }
        try {
          const transfer = uploadFile({
            url: `${origin}${lease.uploadUrl}`,
            filePath: path,
            name: 'file',
            formData: { ...formFields },
            // 传图是唯一按调用类型覆盖默认超时的路径，取法与理由见 `HUB_UPLOAD_TIMEOUT_MS`。
            timeout: HUB_UPLOAD_TIMEOUT_MS,
            success(result) {
              if (!pending.active()) {
                return
              }
              if (result?.statusCode === 204) {
                receipts.set(imageId, authorization)
                leases.delete(lease)
                pending.resolve()
              }
              else {
                pending.reject('unexpected-status')
              }
            },
            fail: () => pending.reject('transport'),
          })
          let listening = false
          try {
            if (onProgress && pending.active()) {
              listening = true
              transfer.onProgressUpdate(progress)
            }
          }
          catch (error) {
            pending.reject('transport')
            safely(() => transfer.offProgressUpdate?.(progress))
            safely(() => transfer.abort())
            throw error
          }
          return {
            abort: () => transfer.abort(),
            dispose() {
              authorization.transferring = false
              if (listening) {
                transfer.offProgressUpdate?.(progress)
              }
            },
          }
        }
        catch (error) {
          authorization.transferring = false
          throw error
        }
      })
    },
    complete(context, imageId) {
      return openRequest<CommunityImageCompletion>((pending) => {
        if (!configured()) {
          throw new WechatCommunityMediaError('not-configured')
        }
        if (!isText(imageId) || !/^[\w-]{1,128}$/.test(imageId)) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        contextOf(context)
        collectExpiredReceipts()
        const receipt = receipts.get(imageId)
        if (!receipt || receipt.context.draftId !== context.draftId || receipt.context.sessionToken !== context.sessionToken) {
          throw new WechatCommunityMediaError('upload-unconfirmed')
        }
        return write(pending, {
          path: communityMediaPath(communityMediaRoutes.imageComplete(context.draftId, imageId)),
          method: 'PUT',
          headers: jsonHeaders(),
          // 合同要求正文必须是 `{}`：空正文与带成员的正文分别对应 400 与 422。
          body: {},
        }, 200, (body) => {
          const image = readImageCompletion(body, imageId, now())
          if (receipts.get(imageId) === receipt) {
            receipts.delete(imageId)
          }
          return image
        })
      })
    },
    cancel(context, imageIds) {
      // 设计文件把取消定位到单图 DELETE（`/images/{imageId}`）；无正文、无动作键。
      // 调用方一次传入多张时逐张发出并把实际关闭的集合合并回包。
      const ids = Array.from(new Set(imageIds))
      const invalid = (): boolean => !ids.length || ids.length > COMMUNITY_MAX_IMAGES || ids.length !== imageIds.length
        || !ids.every(id => /^[\w-]{1,128}$/.test(id))
      let aborted = false
      let task: { abort: () => void } | undefined
      const promise = (async (): Promise<CommunityImageCancellation> => {
        if (!configured()) {
          throw new WechatCommunityMediaError('not-configured')
        }
        contextOf(context)
        if (invalid()) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        const cancelled: string[] = []
        for (const id of ids) {
          if (aborted) {
            throw new WechatCommunityMediaError('aborted')
          }
          const current = send!({
            path: communityMediaPath(communityMediaRoutes.imageCancel(context.draftId, id)),
            method: 'DELETE',
            headers: noBodyHeaders(),
          })
          task = current
          const response = await current.promise
          task = undefined
          if (aborted) {
            throw new WechatCommunityMediaError('aborted')
          }
          if (response.status !== 200) {
            throw new WechatCommunityMediaError(rejectStatus(response))
          }
          const closed = readCancelledImages(response.body, [id])
          if (!closed) {
            throw new WechatCommunityMediaError('invalid-response')
          }
          for (const closedId of closed) {
            receipts.delete(closedId)
            if (!cancelled.includes(closedId)) {
              cancelled.push(closedId)
            }
          }
        }
        return { cancelledImageIds: cancelled }
      })()
      return {
        promise,
        abort() {
          aborted = true
          safely(() => task?.abort())
        },
      }
    },
  }
}

export type { CommunityImageSlot }
