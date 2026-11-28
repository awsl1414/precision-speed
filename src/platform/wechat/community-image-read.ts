import type { CommunityMediaRequestV1, ImageGrantData } from '../../../shared/cloud/media.ts'
import type { CommunityMediaRequest } from '../../features/community-media/contracts.ts'
import type { CommunityImageReadPort, ImageReadScope } from '../../features/community-media/read.ts'
import type { createWechatCloud } from './cloud.ts'
import { isCommunityImageId } from '../../features/community-media/image-projection.ts'

interface HostCallbacks {
  success: () => void
  fail: () => void
}

export interface WechatImageReadHost {
  downloadFile?: (options: {
    url: string
    header: { Authorization: string }
    success: (result: { statusCode: number, tempFilePath: string }) => void
    fail: () => void
  }) => { abort: () => void }
  previewImage?: (options: HostCallbacks & { urls: string[], current: string, showmenu: boolean }) => void
  getFileSystemManager?: () => {
    unlink: (options: { filePath: string, fail: () => void }) => void
  }
}

type DownloadInput = Parameters<CommunityImageReadPort['download']>[0]
type Failure = 'unavailable' | 'invalid-request' | 'invalid-grant' | 'expired' | 'download-failed' | 'aborted'

interface Options {
  origin?: string
  call: ReturnType<typeof createWechatCloud>['call']
  hasSession: (token: string, report: boolean) => boolean
  invalidateSession?: (token: string) => void
  now?: () => number
}

const concurrentDownloads = 4

function isHttpsOrigin(origin: string | undefined): origin is string {
  const match = origin && /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(origin)
  if (!match || match[0] !== origin) {
    return false
  }
  const [, host, port] = match
  return host.length <= 253 && /\.[a-z][a-z0-9-]*$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (port === undefined || (port !== '443' && Number(port) <= 65535))
}

function isTemporaryPath(path: unknown): path is string {
  return typeof path === 'string' && path.trim() === path
    && /^(?:wxfile:\/\/tmp[._/-]|http:\/\/tmp\/)[\w./-]+$/.test(path)
    && !/(?:^|\/)\.{1,2}(?:\/|$)/u.test(path)
}

function isGrantFor(value: unknown, imageId: string, url: string): value is ImageGrantData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const { token, expiresAtMs, images } = value as Partial<ImageGrantData>
  return Object.keys(value).length === 3 && isCommunityImageId(token)
    && typeof expiresAtMs === 'number' && Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0
    && Array.isArray(images) && images.length === 1 && !!images[0]
    && Object.keys(images[0]).length === 2 && images[0].imageId === imageId && images[0].url === url
}

export function createWechatCommunityImageReader(
  { origin, call, hasSession, invalidateSession, now = Date.now }: Options,
  host: WechatImageReadHost | undefined = typeof wx === 'undefined' ? undefined : wx,
): CommunityImageReadPort {
  const queued = new Set<() => void>()
  let running = 0

  function drain() {
    for (const start of queued) {
      if (running >= concurrentDownloads) {
        return
      }
      queued.delete(start)
      running++
      start()
    }
  }

  function canRead(scope: ImageReadScope) {
    return scope.view === 'public' || hasSession(scope.sessionToken, scope.view === 'report')
  }

  function release(path: string) {
    if (isTemporaryPath(path)) {
      try {
        host?.getFileSystemManager?.().unlink({ filePath: path, fail: () => {} })
      }
      catch {
        // 宿主已回收会话临时目录时，文件系统管理器可能不可用。
      }
    }
  }

  function download({ postId, imageId, variant, scope }: DownloadInput): CommunityMediaRequest<string> {
    let pending = true
    let transfer: ReturnType<NonNullable<WechatImageReadHost['downloadFile']>> | undefined
    let deliveredPath: string | undefined
    let reject!: (reason: Failure) => void
    let scheduled!: () => void
    let started = false

    const promise = new Promise<string>((resolve, fail) => {
      reject = (reason) => {
        if (pending) {
          pending = false
          fail(new Error(reason))
        }
      }

      async function start() {
        if (!isHttpsOrigin(origin) || !host?.downloadFile || !host.getFileSystemManager) {
          reject('unavailable')
          return
        }
        if (!isCommunityImageId(postId) || !isCommunityImageId(imageId) || (variant !== 'thumb' && variant !== 'full')
          || (scope.view === 'report' && !isCommunityImageId(scope.reportId)) || !canRead(scope)) {
          reject('invalid-request')
          return
        }
        const url = `${origin}/v1/community/image/${imageId}/${variant}`
        const request: CommunityMediaRequestV1<'community.imageGrant'> = {
          v: 1,
          op: 'community.imageGrant',
          input: scope.view === 'report'
            ? { postId, imageIds: [imageId], variant, view: 'report', reportId: scope.reportId }
            : { postId, imageIds: [imageId], variant, view: scope.view },
          ...(scope.view === 'public' ? {} : { sessionToken: scope.sessionToken }),
        }
        const validate = (value: unknown): value is ImageGrantData => isGrantFor(value, imageId, url)
        let token: string | undefined
        for (let attempt = 0; attempt < 2; attempt++) {
          const startedAt = now()
          const grant = await call(request, validate)
          if (!pending || !canRead(scope)) {
            reject('aborted')
            return
          }
          if (!grant.ok) {
            if (grant.error.code === 'AUTH_REQUIRED' && scope.view !== 'public') {
              invalidateSession?.(scope.sessionToken)
            }
            reject('invalid-grant')
            return
          }
          if (!validate(grant.data)) {
            reject('invalid-grant')
            return
          }
          if (grant.data.expiresAtMs - grant.serverTimeMs > Math.max(0, now() - startedAt)) {
            token = grant.data.token
            break
          }
        }
        if (!pending || !token) {
          reject('expired')
          return
        }
        transfer = host.downloadFile({
          url,
          header: { Authorization: `Bearer ${token}` },
          success({ statusCode, tempFilePath }) {
            if (pending && canRead(scope) && statusCode === 200 && isTemporaryPath(tempFilePath)) {
              pending = false
              deliveredPath = tempFilePath
              resolve(tempFilePath)
            }
            else {
              if (tempFilePath !== deliveredPath) {
                release(tempFilePath)
              }
              reject('download-failed')
            }
          },
          fail: () => reject('download-failed'),
        })
      }

      scheduled = () => {
        started = true
        void start().catch(() => reject('unavailable'))
      }
    })
    function finish() {
      if (started) {
        running--
        drain()
      }
    }
    void promise.then(finish, finish)
    queued.add(scheduled)
    drain()
    return {
      promise,
      abort() {
        if (pending) {
          queued.delete(scheduled)
          reject('aborted')
          try {
            transfer?.abort()
          }
          catch {
            // 取消与下载结束竞争时，迟到的成功回调仍负责回收临时文件。
          }
        }
      },
    }
  }

  return {
    download,
    release,
    preview({ paths, current, scope }) {
      return new Promise<void>((resolve, reject) => {
        if (!host?.previewImage || !canRead(scope) || !paths.includes(current) || !paths.every(isTemporaryPath)) {
          reject(new Error('invalid-preview'))
          return
        }
        host.previewImage({
          urls: paths,
          current,
          showmenu: scope.view === 'public',
          success: resolve,
          fail: () => reject(new Error('preview-failed')),
        })
      })
    },
  }
}
