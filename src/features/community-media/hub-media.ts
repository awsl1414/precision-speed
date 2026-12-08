import type { HubCommunityPort } from '../../platform/hub/community-port.ts'
import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunityMediaRequest } from './contracts.ts'
import type { HubMediaHttpRequest, HubMediaHttpResponse, HubMediaSend } from './platform.ts'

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

/** 预留的 `images[]` 每项只允许合同里的四个字段，不允许多传或漏传；0–9 项均合法。 */
function reservationImages(body: Readonly<Record<string, unknown>> | undefined): boolean {
  const images = body?.images
  return Array.isArray(images) && images.length <= 9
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
    if (/^\/me\/drafts\/[^/]+\/images$/.test(path)
      && keysOnly(body, ['images', 'expectedRevision']) && reservationImages(body)) {
      return 'member'
    }
    if (/^\/posts\/[^/]+\/image-grants$/.test(path)
      && keysOnly(body, ['imageIds', 'variant', 'view', 'reportId']) && imageIds(body)) {
      // `public` 图票可匿名；`mine`/`report` 的依据只有成员会话能成立。
      return body?.view === 'public' ? 'public' : 'member'
    }
    return
  }
  if (method === 'PUT') {
    // 就绪要求空正文，取消不带正文。两者都只对成员开放。
    if (/^\/me\/drafts\/[^/]+\/images\/[^/]+$/.test(path)
      && keysOnly(body, []) && Object.keys(body ?? {}).length === 0) {
      return 'member'
    }
  }
  if (method === 'DELETE') {
    if (/^\/me\/drafts\/[^/]+\/images\/[^/]+$/.test(path) && body === undefined) {
      return 'member'
    }
  }
}

/** 只有 POST（预留与图票签发）需要动作键；就绪/取消以路径上的 imageId 作为幂等键。 */
export function communityMediaRequiresAction({ method }: { method: string, path: string }): boolean {
  return method === 'POST'
}

/**
 * 把配图请求交给 Hub 会话内核：由它加唯一 Bearer、核对目标与会话代次、
 * 拒绝 3xx 与超长响应。这里只负责路径前缀与错误形状的转换。
 */
export function createHubMediaSend(input: {
  readonly base: string
  readonly port: HubCommunityPort
}): HubMediaSend {
  // 调用方传入的 `request.path` 已是应用根相对的全路径（由 `communityMediaPath` 拼出，
  // 含 `/precision-speed/community`），与 `communityMediaUrl` 的范式一致。
  // 这里不能再补一次社区前缀：补过之后是 `…/precision-speed/community/precision-speed/community/…`，
  // Hub 按未知路径返回 404 not_found，图片预留/完成/取消全部失败。
  const { base, port } = input
  return (request: HubMediaHttpRequest): CommunityMediaRequest<HubMediaHttpResponse> => {
    let task: HubTask<{ status: number, headers: Readonly<Record<string, string>>, body?: unknown }> | undefined
    const promise = new Promise<HubMediaHttpResponse>((resolve, reject) => {
      const snapshot = port.current()
      try {
        task = port.requestOnce(snapshot, {
          url: `${base}${request.path}`,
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
