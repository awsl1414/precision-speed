export interface WechatInlineAdScroller {
  readonly top: number
  readonly height: number
  readonly scrollTop: number
  readonly node: WechatMiniprogram.ScrollViewContext
}

export function readWechatInlineAdScroller(selector: string): Promise<WechatInlineAdScroller | null> {
  return new Promise((resolve) => {
    wx.createSelectorQuery().select(selector).fields({ rect: true, size: true, scrollOffset: true, node: true }).exec(([result]) => {
      const scroller = result as WechatInlineAdScroller | null
      resolve(scroller && Number.isFinite(scroller.top) && Number.isFinite(scroller.height) && scroller.height > 0
        && Number.isFinite(scroller.scrollTop)
        && typeof scroller.node?.scrollTo === 'function'
        ? scroller
        : null)
    })
  })
}
