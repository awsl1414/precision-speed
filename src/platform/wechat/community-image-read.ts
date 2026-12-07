import type { CommunityMediaRequest } from '../../features/community-media/contracts.ts'
import type { HubMediaTarget } from '../../features/community-media/hub-media-contract.ts'
import type { HubMediaSend } from '../../features/community-media/platform.ts'
import type { CommunityImageReadPort, ImageReadScope } from '../../features/community-media/read.ts'
import { communityMediaPath, communityMediaRoutes, communityMediaUrl, isCommunityImageVariant, isCommunityImageView, isHubMediaTarget, readImageGrant } from '../../features/community-media/hub-media-contract.ts'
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
  /** 可信 Hub 目标；缺任一项则整体关闭。 */
  readonly target?: HubMediaTarget
  readonly send?: HubMediaSend
  /** 图票签发是必须带 `Idempotency-Key` 的 POST；池空时该次取票不可用。 */
  readonly createActionKey?: () => string | undefined
  readonly now?: () => number
}

const concurrentDownloads = 4

// 图票只对「本人当前版」和「维护者案件证据版」有效，且下架/删除后立刻失权：
// 会话变化或角色撤销后，旧票据不能再用于新的字节请求。
function canRead(scope: ImageReadScope, hasSession: () => boolean): boolean {
  return scope.view === 'public' || hasSession()
}

function isTemporaryPath(path: unknown): path is string {
  return typeof path === 'string' && path.trim() === path
    && /^(?:wxfile:\/\/tmp[._/-]|http:\/\/tmp\/)[\w./-]+$/.test(path)
    && !/(?:^|\/)\.{1,2}(?:\/|$)/u.test(path)
}

export function createWechatCommunityImageReader(
  { target, send, createActionKey, now = Date.now }: Options,
  host: WechatImageReadHost | undefined = typeof wx === 'undefined' ? undefined : wx,
  /** 由装配层提供的会话判定：`mine`/`report` 要求当前代次仍是同一主体。 */
  hasSession: () => boolean = () => false,
): CommunityImageReadPort {
  // 目标只用于拼字节地址；判定一次，之后按可信值使用。
  const usable = isHubMediaTarget(target)
  const appPath = target?.appPath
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

  function grant({ postId, imageId, variant, scope }: DownloadInput): { path: string, body: Record<string, unknown> } {
    return {
      path: communityMediaPath(communityMediaRoutes.imageGrants(postId)),
      body: {
        imageIds: [imageId],
        variant,
        view: scope.view,
        ...(scope.view === 'report' ? { reportId: scope.reportId } : {}),
      },
    }
  }

  function download(input: DownloadInput): CommunityMediaRequest<string> {
    const { postId, imageId, variant, scope } = input
    let pending = true
    let transfer: ReturnType<NonNullable<WechatImageReadHost['downloadFile']>> | undefined
    let ticketTask: CommunityMediaRequest<unknown> | undefined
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
      async function fetchTicket(): Promise<{ token: string } | Failure> {
        const request = grant(input)
        // 图票签发按设计文件必须带规范动作键；没有键时不发请求，按不可用处理。
        const actionKey = createActionKey?.()
        if (!actionKey) {
          return 'unavailable'
        }
        const task = send!({ path: request.path, method: 'POST', headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': actionKey }, body: request.body })
        ticketTask = task
        const response = await task.promise
        ticketTask = undefined
        if (!pending || !canRead(scope, hasSession)) {
          return 'aborted'
        }
        if (response.status === 404) {
          return 'expired'
        }
        if (response.status !== 201) {
          return 'invalid-grant'
        }
        const value = readImageGrant(response.body, { appPath: appPath!, imageIds: [imageId], variant }, now())
        return value ? { token: value.token } : 'invalid-grant'
      }

      async function start() {
        if (!usable || !send || !host?.downloadFile || !host.getFileSystemManager) {
          reject('unavailable')
          return
        }
        if (!isCommunityImageId(postId) || !isCommunityImageId(imageId) || !isCommunityImageVariant(variant)
          || !isCommunityImageView(scope.view) || (scope.view === 'report' && !isCommunityImageId(scope.reportId))
          || !canRead(scope, hasSession)) {
          reject('invalid-request')
          return
        }
        // 图票失效（404）只重取一次；仍失败即停止重试，由页面显示「图片加载失败」。
        let ticket = await fetchTicket()
        if (pending && ticket === 'expired') {
          ticket = await fetchTicket()
        }
        if (!pending) {
          return
        }
        if (typeof ticket === 'string') {
          reject(ticket === 'aborted' ? 'aborted' : 'invalid-grant')
          return
        }
        if (!canRead(scope, hasSession)) {
          reject('aborted')
          return
        }
        const url = communityMediaUrl(target!, communityMediaRoutes.imageBytes(imageId, variant))
        transfer = host.downloadFile({
          url,
          header: { Authorization: `Bearer ${ticket.token}` },
          success({ statusCode, tempFilePath }) {
            if (pending && canRead(scope, hasSession) && statusCode === 200 && isTemporaryPath(tempFilePath)) {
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
            ticketTask?.abort()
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
        if (!host?.previewImage || !canRead(scope, hasSession) || !paths.includes(current) || !paths.every(isTemporaryPath)) {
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
