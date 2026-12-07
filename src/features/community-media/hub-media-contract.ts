import { isCommunityImageId } from './image-projection.ts'

/**
 * 社区配图的路线与 DTO 唯一来源。
 *
 * 依据 Hub `docs/miniapps/precision-speed/community-media-contract.md`：五条路由全部锚定
 * 在草稿或帖子下，字节出口只认图票。页面、适配层和测试都从这里取路径与形状，
 * 不允许在别处再写一遍字面量——Hub 改路径时只有本文件需要动。
 */

/** 社区路由根相对应用根（`/api/v1/apps/{app}`）。 */
export const communityPathPrefix = '/precision-speed/community'

export type CommunityImageVariant = 'thumb' | 'full'
export const communityImageVariants: readonly CommunityImageVariant[] = ['thumb', 'full']

export function isCommunityImageVariant(value: unknown): value is CommunityImageVariant {
  return value === 'thumb' || value === 'full'
}

/** 图票作用范围；`public` 可匿名，其余要求当前应用有效会话。 */
export type CommunityImageView = 'public' | 'mine' | 'report'
export const communityImageViews: readonly CommunityImageView[] = ['public', 'mine', 'report']

export function isCommunityImageView(value: unknown): value is CommunityImageView {
  return value === 'public' || value === 'mine' || value === 'report'
}

function segment(value: string): string {
  const encoded = encodeURIComponent(value)
  // 逐段编码必须可逆，否则 `/`、`.`、`..` 会在服务端被归一成另一条路由。
  if (!encoded || decodeURIComponent(encoded) !== value || /[^\w%.-]/.test(encoded)) {
    throw new Error('invalid community media path segment')
  }
  return encoded
}

export const communityMediaRoutes = {
  /** 预留 0–9 个私有上传槽位（F1 事务签发）。 */
  imageReserve: (draftId: string) => `/me/drafts/${segment(draftId)}/images`,
  /** 声明字节已写完，服务端封存并登记精确代次（PUT）。 */
  imageComplete: (draftId: string, imageId: string) =>
    `/me/drafts/${segment(draftId)}/images/${segment(imageId)}`,
  /** 取消单个未封存槽位（DELETE）。设计文件把路径定位到单图，批量取消由调用方逐张发出。 */
  imageCancel: (draftId: string, imageId: string) =>
    `/me/drafts/${segment(draftId)}/images/${segment(imageId)}`,
  /** 签发 300 秒图票；`public` 可匿名，`mine`/`report` 要求会话。 */
  imageGrants: (postId: string) => `/posts/${segment(postId)}/image-grants`,
  /** 字节出口；只接受单值 `Authorization: Bearer <图票>`。 */
  imageBytes: (imageId: string, variant: CommunityImageVariant) => `/images/${segment(imageId)}/${variant}`,
} as const

/** 应用根下的私有上传入口；`uploadUrl` 由服务端签发，客户端只做前缀校验。 */
export const privateUploadsPrefix = '/platform/files/'

/**
 * 可信 Hub 目标。`origin` 只含 HTTPS 源，`appPath` 是 `/api/v1/apps/{app}`。
 * 客户端只用这两个值拼绝对地址，不采信回包里的主机名或跳转。
 */
export interface HubMediaTarget {
  readonly origin: string
  readonly appPath: string
}

/** 应用根相对的路径（也就是 Hub 回包里 `url` 的形式）。 */
export function communityMediaPath(route: string): string {
  return `${communityPathPrefix}${route}`
}

/** 可信目标必须同时满足：HTTPS 源 + 形如 `/api/v1/apps/{app}` 的应用根。 */
export function isHubMediaTarget(value: unknown): value is HubMediaTarget {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const { origin, appPath } = value as Partial<HubMediaTarget>
  return typeof origin === 'string' && /^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(origin)
    && typeof appPath === 'string' && /^\/api\/v1\/apps\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(appPath)
}

/** 绝对请求地址：只由可信目标与已校验的规范路径拼成（含应用根）。 */
export function communityMediaUrl(target: HubMediaTarget, route: string): string {
  return `${target.origin}${target.appPath}${communityMediaPath(route)}`
}

export interface CommunityImageSlot {
  readonly localImageId: string
  readonly imageId: string
  readonly expiresAtMs: number
  readonly uploaded: boolean
  readonly uploadUrl?: string
  readonly formFields?: Readonly<Record<string, string>>
}

export interface CommunityImageCompletion {
  readonly imageId: string
  readonly state: 'ready'
  readonly expiresAtMs: number
}

export interface CommunityImageGrant {
  readonly token: string
  readonly expiresAtMs: number
  readonly images: readonly { readonly imageId: string, readonly url: string }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value)
  return required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key))
}

function readFormFields(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) {
    return
  }
  const fields: Record<string, string> = {}
  for (const [key, field] of Object.entries(value)) {
    // 表单凭据由 Hub 按 F1 签发，客户端不改写字段名，也不接受会覆盖文件字段的名字。
    if (!/^[A-Z_][\w-]*$/i.test(key) || typeof field !== 'string' || ['file', 'constructor', 'prototype'].includes(key.toLowerCase())) {
      return
    }
    fields[key] = field
  }
  return Object.keys(fields).length > 0 ? Object.freeze(fields) : undefined
}

/** 预留回包的 `slots[]` 必须与请求输入同序、同 `localImageId`，否则无法把槽对回本机图片。 */
export function readImageSlots(value: unknown, expected: readonly { readonly localImageId: string }[], now: number, appPath: string): readonly CommunityImageSlot[] {
  if (!isRecord(value) || !hasExactKeys(value, ['slots']) || !Array.isArray(value.slots)
    || value.slots.length !== expected.length) {
    return []
  }
  const slots: CommunityImageSlot[] = []
  for (const [index, raw] of value.slots.entries()) {
    const order = expected[index]!
    if (!isRecord(raw) || !hasExactKeys(raw, ['localImageId', 'imageId', 'expiresAtMs', 'uploaded'], ['uploadUrl', 'formFields'])
      || raw.localImageId !== order.localImageId || !isCommunityImageId(raw.imageId)
      || !isTime(raw.expiresAtMs) || raw.expiresAtMs <= now || typeof raw.uploaded !== 'boolean') {
      return []
    }
    const { imageId, expiresAtMs, uploaded } = raw
    if (uploaded) {
      // 已封存的槽只能复用，Hub 不会为它再签一份表单。
      if (raw.uploadUrl !== undefined || raw.formFields !== undefined) {
        return []
      }
      slots.push({ localImageId: order.localImageId, imageId, expiresAtMs, uploaded: true })
      continue
    }
    // 上传地址只允许**本应用根下**的私有入口：不带主机名、查询、片段或重复斜线。
    // Hub 签发的是 `/api/v1/apps/{app}/platform/files/{uploadId}`（含应用根，见 Hub
    // `src/platform/storage/mod.rs`），所以必须连应用根一起匹配：只认裸 `/platform/files/`
    // 会把合法地址全部判成坏回包（配图永远传不上去）；只认后缀又会放行跨应用地址。
    // 前缀之后必须正好一段 uploadId，多出的路径段可能把字节写到别的入口。
    const uploadPrefix = `${appPath}${privateUploadsPrefix}`
    if (!isText(raw.uploadUrl) || !appPath.startsWith('/api/v1/apps/')
      || !raw.uploadUrl.startsWith(uploadPrefix)
      || raw.uploadUrl.length === uploadPrefix.length
      || raw.uploadUrl.slice(uploadPrefix.length).includes('/')
      || /[?#\\]|\/\//.test(raw.uploadUrl)) {
      return []
    }
    const formFields = readFormFields(raw.formFields)
    if (!formFields) {
      return []
    }
    slots.push({ localImageId: order.localImageId, imageId, expiresAtMs, uploaded: false, uploadUrl: raw.uploadUrl, formFields })
  }
  return slots
}

export function readImageCompletion(value: unknown, imageId: string, now: number): CommunityImageCompletion | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['imageId', 'state', 'expiresAtMs'])
    || value.imageId !== imageId || value.state !== 'ready' || !isTime(value.expiresAtMs) || value.expiresAtMs <= now) {
    return
  }
  return { imageId, state: 'ready', expiresAtMs: value.expiresAtMs }
}

/**
 * 取消回包是账目清单：只包含服务端实际关闭的槽位，必须是被请求集合的子集。
 * 未出现在清单里的槽位仍归服务端，客户端不得自行当作已关闭复用。
 */
export function readCancelledImages(value: unknown, requested: readonly string[]): readonly string[] | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['cancelledImageIds']) || !Array.isArray(value.cancelledImageIds)) {
    return
  }
  const wanted = new Set(requested)
  const cancelled = Array.from(value.cancelledImageIds)
  if (new Set(cancelled).size !== cancelled.length || !cancelled.every(id => isCommunityImageId(id) && wanted.has(id))) {
    return
  }
  return cancelled
}

/**
 * 图票回包只承诺这一次请求真正可读的图片与字节地址。地址必须是同应用社区根下的
 * `/images/{imageId}/{variant}`，不接受主机名、查询、片段或其它变体。
 */
export function readImageGrant(
  value: unknown,
  expected: { readonly appPath: string, readonly imageIds: readonly string[], readonly variant: CommunityImageVariant },
  now: number,
): CommunityImageGrant | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['token', 'expiresAtMs', 'images'])
    || !isText(value.token) || !isTime(value.expiresAtMs) || value.expiresAtMs <= now
    || !Array.isArray(value.images) || value.images.length !== expected.imageIds.length) {
    return
  }
  const images: { imageId: string, url: string }[] = []
  for (const [index, raw] of value.images.entries()) {
    const imageId = expected.imageIds[index]!
    const url = `${expected.appPath}${communityMediaPath(communityMediaRoutes.imageBytes(imageId, expected.variant))}`
    if (!isRecord(raw) || !hasExactKeys(raw, ['imageId', 'url']) || raw.imageId !== imageId || raw.url !== url) {
      return
    }
    images.push({ imageId, url: raw.url })
  }
  return { token: value.token, expiresAtMs: value.expiresAtMs, images }
}
