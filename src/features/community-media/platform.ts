import type { CommunityMediaRequest } from './contracts.ts'

/**
 * 配图平台接缝：写图、取授权、取字节都只经这条应用根相对路径的 HTTPS 出口。
 *
 * Hub 合同规定私有上传落在应用根（不是社区根），字节出口只认图票，因此页面侧
 * 无法用「会话 Bearer」换取任何字节；适配层只负责把请求原样发出并按合同校验回包。
 */

/** 应用根相对的 HTTP 请求；`path` 必须是从 `/` 起的规范路径，不含主机名与查询。 */
export interface HubMediaHttpRequest {
  readonly path: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly headers: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
}

export interface HubMediaHttpResponse {
  readonly status: number
  readonly body?: unknown
}

/** 已带唯一 Bearer 与会话代次校验的单次请求；失败以拒绝表达，不回落到旧云。 */
export type HubMediaSend = (request: HubMediaHttpRequest) => CommunityMediaRequest<HubMediaHttpResponse>

export interface CommunityMediaUploadProgress {
  readonly localImageId: string
  readonly imageId: string
  readonly percent: number
  readonly bytesSent: number
  readonly bytesExpected: number
}
