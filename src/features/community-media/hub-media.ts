import type { HubCommunityPort } from '../../platform/hub/community-port.ts'
import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunityMediaRequest } from './contracts.ts'
import type { HubMediaHttpRequest, HubMediaHttpResponse, HubMediaSend } from './platform.ts'
import { communityPathPrefix } from './hub-media-contract.ts'

/**
 * 配图路由的访问策略与传输桥。
 *
 * 路由字面量只在 `hub-media-contract.ts` 出现一次；这里只决定「这条路由要什么凭据、
 * 要不要动作头」。会话内核的路径白名单直接委托本模块，避免平台层再抄一遍路径。
 */

type MediaAccess = 'public' | 'member' | undefined

interface MediaRoute {
  readonly method: string
  readonly path: string
  readonly query?: string
  readonly body?: Readonly<Record<string, unknown>>
}

function keysOnly(body: Readonly<Record<string, unknown>> | undefined, allowed: readonly string[]): boolean {
  return !!body && Object.keys(body).every(key => allowed.includes(key))
}

/** 预留的 `images[]` 每项只允许合同里的四个字段，不允许多传或漏传。 */
function reservationImages(body: Readonly<Record<string, unknown>> | undefined): boolean {
  const images = body?.images
  return Array.isArray(images) && images.length > 0 && images.length <= 9
    && images.every((item) => {
      if (typeof item !== 'object' || item === null) {
        return false
      }
      const keys = Object.keys(item)
      return keys.every(key => ['localImageId', 'sizeBytes', 'mime', 'replacesImageId'].includes(key))
        && keys.includes('localImageId') && keys.includes('sizeBytes') && keys.includes('mime')
    })
}

const imageIds = (body: Readonly<Record<string, unknown>> | undefined): boolean => Array.isArray(body?.imageIds)

/**
 * 社区根相对的配图路由。`public` 允许游客（仅图票的公开范围），其余要求当前应用会话。
 */
export function communityMediaAccess({ method, path, query, body }: MediaRoute): MediaAccess {
  if (query) {
    // 合同规定这些入口都不接受查询参数。
    return
  }
  if (method === 'POST') {
    if (/^\/me\/drafts\/[^/]+\/image-reservations$/.test(path)
      && keysOnly(body, ['images', 'expectedRevision']) && reservationImages(body)) {
      return 'member'
    }
    if (/^\/me\/drafts\/[^/]+\/image-reservations\/[^/]+\/completion$/.test(path)
      && keysOnly(body, []) && Object.keys(body ?? {}).length === 0) {
      return 'member'
    }
    if (/^\/me\/drafts\/[^/]+\/image-cancellations$/.test(path)
      && keysOnly(body, ['imageIds']) && imageIds(body)) {
      return 'member'
    }
    if (/^\/posts\/[^/]+\/image-grants$/.test(path)
      && keysOnly(body, ['imageIds', 'variant', 'view', 'reportId']) && imageIds(body)) {
      // `public` 图票可匿名；`mine`/`report` 的依据只有成员会话能成立。
      return body?.view === 'public' ? 'public' : 'member'
    }
  }
}

/** 图票签发是唯一不带动作头的写入口；其余三条写入必须带两个动作头。 */
export function communityMediaRequiresAction({ method, path }: { method: string, path: string }): boolean {
  return method !== 'GET' && !/^\/posts\/[^/]+\/image-grants$/.test(path)
}

/**
 * 把配图请求交给 Hub 会话内核：由它加唯一 Bearer、核对目标与会话代次、
 * 拒绝 3xx 与超长响应。这里只负责路径前缀与错误形状的转换。
 */
export function createHubMediaSend(input: {
  readonly base: string
  readonly pathPrefix?: string
  readonly port: HubCommunityPort
}): HubMediaSend {
  const { base, port } = input
  const pathPrefix = input.pathPrefix ?? communityPathPrefix
  return (request: HubMediaHttpRequest): CommunityMediaRequest<HubMediaHttpResponse> => {
    let task: HubTask<{ status: number, headers: Readonly<Record<string, string>>, body?: unknown }> | undefined
    const promise = new Promise<HubMediaHttpResponse>((resolve, reject) => {
      const snapshot = port.current()
      try {
        task = port.requestOnce(snapshot, {
          url: `${base}${pathPrefix}${request.path}`,
          method: request.method,
          headers: { ...request.headers },
          ...(request.body ? { body: request.body as never } : {}),
          cache: 'no-store',
          redirect: 'error',
          retries: 0,
          credentials: 'omit',
        })
      }
      catch (reason) {
        reject(reason instanceof Error ? reason : new Error('media request rejected'))
        return
      }
      task.result.then((response) => {
        resolve({ status: response.status, ...(response.body !== undefined ? { body: response.body } : {}) })
      }, reject)
    })
    return {
      promise,
      abort() {
        try {
          task?.cancel()
        }
        catch {
          // 取消失败不改变本地已结算的结果。
        }
      },
    }
  }
}
