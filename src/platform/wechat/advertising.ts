import type { AdvertisingPage, AdvertisingPlatformEvent } from '../../features/advertising/index.ts'

export type WechatInlineAdUnits = Readonly<Partial<Record<AdvertisingPage, string>>>

export interface WechatInlineAdViewport {
  readonly top: number
  readonly height: number
}

export function getWechatInlineAdUnit(page: AdvertisingPage, units?: WechatInlineAdUnits): string {
  return units?.[page]?.trim() ?? ''
}

export function readWechatInlineAdWindow(): WechatInlineAdViewport {
  return { top: 0, height: wx.getWindowInfo().windowHeight }
}

export function readWechatInlineAdEvent(type: string): AdvertisingPlatformEvent['type'] | undefined {
  switch (type) {
    case 'load': return 'loaded'
    case 'error': return 'failed'
    case 'close':
    case 'hide': return 'closed'
  }
}
