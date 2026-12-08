import type { EnsureSessionResult, IdentityCredential } from '../identity/contracts.ts'

export type CommunityImageSource = 'album' | 'camera'
export type CommunityImageMime = 'image/jpeg' | 'image/png' | 'image/webp'

export type CommunityImageInspection
  = | {
    readonly status: 'readable'
    readonly sizeBytes: number
    readonly format: 'jpeg' | 'png' | 'webp' | 'heic' | 'unsupported'
    readonly animated: boolean
  }
  | { readonly status: 'damaged' | 'processing-failed' }

export type CommunityMediaPick
  = | { readonly status: 'selected', readonly paths: readonly string[] }
    | { readonly status: 'cancelled' | 'permission-denied' | 'selection-failed' }

export interface CommunityMediaSource {
  readonly choose: (source: CommunityImageSource, count: number) => Promise<CommunityMediaPick>
  // 必须检查文件字节及可解码性，后缀和宿主返回的媒体类型无法区分真实格式或动画。
  readonly inspect: (path: string) => Promise<CommunityImageInspection>
  readonly convertHeic?: (path: string) => Promise<string>
}

export interface CommunityImageReservation {
  readonly localImageId: string
  readonly sizeBytes: number
  readonly mime: CommunityImageMime
  // 仅在服务端确认关闭了同一本地图的上一个槽位后携带，指向那个精确槽位（F1 替换）。
  readonly replacesImageId?: string
}

export interface CommunityMediaContext {
  readonly draftId: string
  readonly sessionToken: string
  // 已提交草稿的修订预留必须携带当前版本号；新草稿省略，Hub 对多余值回 409。
  readonly expectedRevision?: number
}

export type CommunityImageLease = {
  readonly localImageId: string
  readonly imageId: string
  readonly expiresAtMs: number
} & (
  | { readonly uploaded: true }
  | { readonly uploaded: false, readonly uploadUrl: string, readonly formFields: Readonly<Record<string, string>> }
)

export interface CommunityMediaRequest<T> {
  readonly promise: Promise<T>
  readonly abort: () => void
}

export interface CommunityMediaStorage {
  // 对同一账号、草稿及本地图 ID 重复预留时，已封存的有效资产须返回 uploaded。
  readonly reserve: (context: CommunityMediaContext, image: CommunityImageReservation) => CommunityMediaRequest<CommunityImageLease>
  readonly upload: (lease: Extract<CommunityImageLease, { uploaded: false }>, path: string) => CommunityMediaRequest<void>
  readonly complete: (context: CommunityMediaContext, imageId: string) => CommunityMediaRequest<{
    readonly imageId: string
    readonly state: 'ready'
    readonly expiresAtMs: number
  }>
  // 返回服务端实际关闭的槽位清单；未被关闭的槽位仍归服务端，不能当作可复用。
  readonly cancel: (context: CommunityMediaContext, imageIds: readonly string[]) => CommunityMediaRequest<CommunityImageCancellation>
}

export interface CommunityImageCancellation {
  readonly cancelledImageIds: readonly string[]
}

export type CommunityImageSelectionFailure = 'too-large' | 'unsupported-format' | 'damaged' | 'processing-failed'

export type CommunityMediaSelection
  = | { readonly status: 'added', readonly addedCount: number, readonly issues: readonly { readonly index: number, readonly reason: CommunityImageSelectionFailure }[] }
    | { readonly status: 'busy' | 'limit' | 'cancelled' | 'permission-denied' | 'selection-failed' }

export type CommunityMediaUploadFailure = 'reserve' | 'upload' | 'complete' | 'expired'

/**
 * 失败的「用户能否行动」分类，与阶段名（`reason`）并存：阶段说在哪一步失败，分类说为什么。
 *
 * 分开的原因是页面上不能对所有失败都给「重试」：同一张图被格式/大小拒掉，重试必然同样失败；
 * 版本未开启与自身缺陷更是用户做什么都没用。给虚假的操作建议比不给建议更糟。
 */
export type MediaUploadCause = 'not-signed-in' | 'retryable' | 'rejected' | 'unavailable' | 'fault'

/**
 * 这一张图是否值得提供「重试」入口。
 *
 * 分类缺失（旧记录或未映射的原因）按可重试处理：宁可多给一次机会，也不要凭不确定就收走
 * 用户唯一的恢复手段。只有明确判定不可行动的（未开启、自身缺陷、图被拒、未登录）才不给。
 */
export function retryableImageFailure(image: { readonly status: string, readonly cause?: MediaUploadCause }): boolean {
  return image.status === 'failed' && (image.cause === undefined || image.cause === 'retryable')
}

export type CommunityDraftImage = CommunityImageReservation & { readonly path: string } & {
  // 服务端按有序 `imageIds` 的零基 `index` 指出某张图不合格时只标记该图，其余就绪项保留。
  readonly issue?: true
} & (
  | { readonly status: 'local' | 'uploading' | 'uploaded' }
  | { readonly status: 'failed', readonly reason: CommunityMediaUploadFailure, readonly cause?: MediaUploadCause }
)

export interface CommunityBoundDraftImage {
  readonly localImageId: string
  readonly imageId: string
  readonly status: 'bound'
  readonly issue?: true
}

export interface CommunityMediaSnapshot {
  readonly images: readonly (CommunityDraftImage | CommunityBoundDraftImage)[]
  readonly remaining: number
  readonly uploadedCount: number
  readonly status: 'idle' | 'selecting' | 'uploading'
}

export type CommunityMediaUploadResult
  = | { readonly status: 'ready', readonly imageIds: readonly string[] }
    | { readonly status: 'failed', readonly localImageIds: readonly string[] }
    | { readonly status: 'handoff-failed', readonly error: unknown }
    | { readonly status: 'busy' | 'confirmation-required' | 'auth-required' | 'cancelled' }

export interface CommunityMediaDependencies {
  readonly draftId: string
  readonly boundImages?: readonly CommunityBoundDraftImage[]
  // 修订已提交草稿时传给预留，让服务端核对当前版本。
  readonly expectedRevision?: number
  // 同一草稿重建控制器时也要分配新 ID，避免新文件复用旧文件的封存槽。
  readonly createLocalImageId: () => string
  readonly now: () => number
  readonly currentCredential: () => IdentityCredential | null
  readonly media: CommunityMediaSource
  readonly storage: CommunityMediaStorage
}

export interface CommunityMediaDraft {
  readonly getSnapshot: () => CommunityMediaSnapshot
  readonly subscribe: (listener: (snapshot: CommunityMediaSnapshot) => void) => () => void
  readonly select: (source: CommunityImageSource, replaceId?: string) => Promise<CommunityMediaSelection>
  readonly moveToCover: (localImageId: string) => boolean
  readonly remove: (localImageId: string) => boolean
  // 提交被 `422` 按 `index` 拒绝时标记具体图片，不自动剥图，也不清其余已就绪项。
  readonly markIssue: (imageIds: readonly string[]) => boolean
  // 发帖接入可在交接回调内同步发起当次提交。提交标识和已发出请求的状态查证由发帖流程持有。
  readonly confirmUpload: (confirmation: EnsureSessionResult, onReady?: (imageIds: readonly string[]) => void) => Promise<CommunityMediaUploadResult>
  readonly cancelUpload: () => boolean
  readonly discard: () => void
}
