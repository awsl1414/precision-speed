import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { CommunityImageLease, CommunityMediaContext, CommunityMediaRequest, CommunityMediaStorage } from '../../features/community-media/contracts.ts'
import type { CommunityMediaCloudRequest, CommunityMediaCloudRoute, CommunityMediaUploadProgress } from '../../features/community-media/platform.ts'
import { COMMUNITY_MAX_IMAGE_BYTES, COMMUNITY_MAX_IMAGES } from '../../features/community-media/selection.ts'
import { isWechatLocalMediaPath } from './community-media-source.ts'

export { createWechatCommunityMediaSource } from './community-media-source.ts'
export type { WechatCommunityMediaSourceHost } from './community-media-source.ts'

type PendingLease = Extract<CommunityImageLease, { uploaded: false }>
type CompletedImage = Awaited<ReturnType<CommunityMediaStorage['complete']>['promise']>
type UploadProgress = WechatMiniprogram.UploadTaskOnProgressUpdateListenerResult
type ProgressListener = (progress: UploadProgress) => void
type ErrorReason = 'not-configured' | 'invalid-request' | 'invalid-response' | 'cloud-rejected'
  | 'invalid-endpoint' | 'upload-unconfirmed' | 'transport' | 'unexpected-status' | 'aborted'

export interface WechatCommunityMediaUploadHost {
  uploadFile?: (options: {
    url: string
    filePath: string
    name: 'file'
    formData: Readonly<Record<string, string>>
    success: (result: { statusCode: number }) => void
    fail: () => void
  }) => {
    abort: () => void
    onProgressUpdate: (listener: ProgressListener) => void
    offProgressUpdate?: (listener: ProgressListener) => void
  }
}

export interface WechatCommunityMediaStorageOptions {
  readonly uploadOrigin?: string
  readonly request?: CommunityMediaCloudRoute
  readonly createMutation?: () => CloudMutationV1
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validateOrigin(origin?: string): string | undefined {
  const match = origin && /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(origin)
  if (!match || match[0] !== origin) {
    return
  }
  const [, domain, port] = match
  if (domain.length <= 253 && /\.[a-z][a-z0-9-]*$/.test(domain)
    && domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (!port || (port !== '443' && Number(port) <= 65535))) {
    return origin
  }
}

function readFormFields(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) {
    return
  }
  const fields: Record<string, string> = {}
  const names = new Set<string>()
  for (const [key, field] of Object.entries(value)) {
    const name = key.toLowerCase()
    // COS 的签名表单通过 acl=default 继承已配置私有桶的权限，改写字段会使签名失效。
    const unsafeAcl = (name === 'acl' || name === 'x-cos-acl')
      && field !== 'private' && !(name === 'acl' && field === 'default')
    if (!/^[a-z][\w-]*$/i.test(key) || key.trim() !== key || typeof field !== 'string' || names.has(name)
      || ['file', 'success_action_redirect', 'constructor', 'prototype'].includes(name)
      || name.startsWith('x-cos-grant-') || unsafeAcl) {
      return
    }
    names.add(name)
    fields[key] = field
  }
  if (isText(fields.key) && isText(fields.policy) && fields.success_action_status === '204') {
    return Object.freeze(fields)
  }
}

function readLease(input: unknown, localImageId: string, uploadOrigin: string, now: number): CommunityImageLease {
  if (!isRecord(input) || !Array.isArray(input.slots) || input.slots.length !== 1) {
    throw new WechatCommunityMediaError('invalid-response')
  }
  const slot: unknown = input.slots[0]
  if (!isRecord(slot) || slot.localImageId !== localImageId || !isText(slot.imageId) || !isByteCount(slot.expiresAtMs) || slot.expiresAtMs <= now) {
    throw new WechatCommunityMediaError('invalid-response')
  }
  const { imageId, expiresAtMs, uploaded, uploadUrl } = slot
  if (uploaded === true && slot.formFields === undefined && uploadUrl === undefined) {
    return Object.freeze({ localImageId, imageId, expiresAtMs, uploaded })
  }
  if (uploadUrl !== uploadOrigin && uploadUrl !== `${uploadOrigin}/`) {
    throw new WechatCommunityMediaError('invalid-endpoint')
  }
  const formFields = readFormFields(slot.formFields)
  if (uploaded !== false || !formFields) {
    throw new WechatCommunityMediaError('invalid-response')
  }
  return Object.freeze({ localImageId, imageId, expiresAtMs, uploaded, uploadUrl, formFields })
}

function readComplete(value: unknown, imageId: string, now: number): CompletedImage {
  if (!isRecord(value) || value.imageId !== imageId || value.state !== 'ready' || !isByteCount(value.expiresAtMs) || value.expiresAtMs <= now) {
    throw new WechatCommunityMediaError('invalid-response')
  }
  return { imageId, state: 'ready', expiresAtMs: value.expiresAtMs }
}

export function createWechatCommunityMediaStorage(
  { uploadOrigin, request, createMutation, now = Date.now, onProgress }: WechatCommunityMediaStorageOptions = {},
  host: WechatCommunityMediaUploadHost | undefined = typeof wx === 'undefined' ? undefined : wx,
): CommunityMediaStorage {
  const origin = validateOrigin(uploadOrigin)
  const leases = new WeakMap<PendingLease, UploadAuthorization>()
  const receipts = new Map<string, UploadAuthorization>()

  function mutation(context: CommunityMediaContext): { v: 1, sessionToken: string, mutation: CloudMutationV1 } {
    if (!isText(context.draftId) || !isText(context.sessionToken)) {
      throw new WechatCommunityMediaError('invalid-request')
    }
    const identifier = createMutation?.()
    if (!identifier || !isText(identifier.requestId) || !isByteCount(identifier.startedAtMs)) {
      throw new WechatCommunityMediaError('invalid-request')
    }
    return { v: 1, sessionToken: context.sessionToken, mutation: identifier }
  }

  function collectExpiredReceipts(): void {
    for (const [imageId, { lease }] of receipts) {
      if (lease.expiresAtMs <= now()) {
        receipts.delete(imageId)
      }
    }
  }

  function call<T>(pending: PendingRequest<T>, payload: CommunityMediaCloudRequest, read: (value: unknown) => T): HostTask {
    const cloudTask = request!(payload)
    void cloudTask.promise.then((response) => {
      if (!pending.active()) {
        return
      }
      if (!isRecord(response) || !isText(response.requestId) || !isByteCount(response.serverTimeMs)) {
        pending.reject('invalid-response')
      }
      else if (response.ok === false) {
        pending.reject('cloud-rejected')
      }
      else if (response.ok === true) {
        pending.resolve(read(response.data))
      }
      else {
        pending.reject('invalid-response')
      }
    }).catch((error: unknown) => pending.reject(error instanceof WechatCommunityMediaError ? error.reason : 'transport'))
    return { abort: () => cloudTask.abort() }
  }

  return {
    reserve(context, image) {
      return openRequest<CommunityImageLease>((pending) => {
        if (!origin || !request || !host?.uploadFile || !createMutation) {
          throw new WechatCommunityMediaError('not-configured')
        }
        if (!isText(image.localImageId) || !isByteCount(image.sizeBytes) || image.sizeBytes < 1 || image.sizeBytes > COMMUNITY_MAX_IMAGE_BYTES
          || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mime)) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        collectExpiredReceipts()
        const { draftId, sessionToken } = context
        const { localImageId, sizeBytes, mime } = image
        return call(pending, {
          ...mutation(context),
          op: 'community.reserveImages',
          input: { draftId, images: [{ localImageId, sizeBytes, mime }] },
        }, (value) => {
          const lease = readLease(value, localImageId, origin, now())
          if (!lease.uploaded) {
            leases.set(lease, { context: { draftId, sessionToken }, lease, transferring: false })
          }
          return lease
        })
      })
    },
    upload(lease, path) {
      return openRequest<void>((pending) => {
        if (!origin || !request || !host?.uploadFile || !createMutation) {
          throw new WechatCommunityMediaError('not-configured')
        }
        const authorization = leases.get(lease)
        if (!authorization || authorization.transferring || lease.expiresAtMs <= now() || !isWechatLocalMediaPath(path)) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        authorization.transferring = true
        const { localImageId, imageId, uploadUrl, formFields } = lease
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
          const transfer = host.uploadFile({
            url: uploadUrl,
            filePath: path,
            name: 'file',
            formData: { ...formFields },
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
      return openRequest<CompletedImage>((pending) => {
        if (!request || !origin || !createMutation) {
          throw new WechatCommunityMediaError('not-configured')
        }
        collectExpiredReceipts()
        const receipt = receipts.get(imageId)
        if (!receipt || receipt.context.draftId !== context.draftId || receipt.context.sessionToken !== context.sessionToken) {
          throw new WechatCommunityMediaError('upload-unconfirmed')
        }
        return call(pending, {
          ...mutation(context),
          op: 'community.completeImage',
          input: { draftId: context.draftId, imageId },
        }, (value) => {
          const image = readComplete(value, imageId, now())
          if (receipts.get(imageId) === receipt) {
            receipts.delete(imageId)
          }
          return image
        })
      })
    },
    cancel(context, imageIds) {
      return openRequest<void>((pending) => {
        if (!request || !origin || !createMutation) {
          throw new WechatCommunityMediaError('not-configured')
        }
        const ids = new Set(imageIds)
        if (!ids.size || ids.size > COMMUNITY_MAX_IMAGES || ids.size !== imageIds.length
          || !Array.from(ids).every(id => /^[\w-]{1,128}$/.test(id))) {
          throw new WechatCommunityMediaError('invalid-request')
        }
        return call(pending, {
          ...mutation(context),
          op: 'community.cancelImages',
          input: { draftId: context.draftId, imageIds: [...ids] },
        }, (value) => {
          const cancelled = isRecord(value) && value.cancelledImageIds
          if (!Array.isArray(cancelled) || new Set(cancelled).size !== cancelled.length
            || !Array.from(cancelled).every(id => ids.has(id))) {
            throw new WechatCommunityMediaError('invalid-response')
          }
          for (const id of cancelled) {
            receipts.delete(id)
          }
        })
      })
    },
  }
}
