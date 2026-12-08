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
  readonly redirect?: 'manual'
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

/** 宿主平台探测：开发者工具与真机对 `redirect` 的处理不同，见 `redirectOptionForHost`。 */
export function readHostPlatform(): string | undefined {
  try {
    return wx.getDeviceInfo?.().platform
  }
  catch {
    // 非小程序宿主（离线测试、Web 预览）没有 wx，按真机处理更保守。
    return undefined
  }
}

/**
 * 开发者工具在发送后才为 `redirect: 'manual'` 追加 `_wx_redirect=manual`，Hub 按设计拒绝未声明的
 * 查询键，不为任何前缀开特例（D-09），发送前剥离因此无效。只能让 DevTools 不发送该选项；真机没有
 * 追加行为，继续禁跳转，目标仍由 3xx 判失败和 `stripToolParam` 兜住。
 */
export function redirectOptionForHost(platform: string | undefined): { readonly redirect?: 'manual' } {
  return platform === 'devtools' ? {} : { redirect: 'manual' }
}
