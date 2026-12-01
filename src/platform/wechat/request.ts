type Headers = Readonly<Record<string, unknown>>

export interface WechatResponseHeaders {
  readonly header: Headers
  readonly statusCode?: number
}

interface WechatRequestOptions {
  readonly url: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly data?: ArrayBuffer
  readonly header: Readonly<Record<string, string>>
  readonly timeout: number
  readonly redirect: 'manual'
  readonly enableCache: false
  readonly enableProfile: false
  readonly dataType: 'other'
  readonly responseType: 'arraybuffer'
  readonly success: (response: WechatResponseHeaders & { statusCode: number, data: unknown }) => void
  readonly fail: (error: { errMsg: string }) => void
  readonly complete: () => void
}

interface WechatRequestTask {
  abort: () => void
  onHeadersReceived: (listener: (response: WechatResponseHeaders) => void) => void
  offHeadersReceived: (listener: (response: WechatResponseHeaders) => void) => void
}

export type WechatRequest = (options: WechatRequestOptions) => WechatRequestTask

export const requestWechat: WechatRequest = options => wx.request<ArrayBuffer>(options)
