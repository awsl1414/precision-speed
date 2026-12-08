export interface WechatInlineAdScroller {
  readonly top: number
  readonly height: number
  readonly scrollTop: number
  readonly node: WechatMiniprogram.ScrollViewContext
}

export function readWechatInlineAdScroller(selector: string, bottomOverlay?: string): Promise<WechatInlineAdScroller | null> {
  return new Promise((resolve) => {
    const query = wx.createSelectorQuery()
    query.select(selector).fields({ rect: true, size: true, scrollOffset: true, node: true })
    if (bottomOverlay) {
      query.select(bottomOverlay).boundingClientRect()
    }
    query.exec(([result, overlay]) => {
      const scroller = result as WechatInlineAdScroller | null
      if (!scroller || !Number.isFinite(scroller.top) || !Number.isFinite(scroller.height) || !Number.isFinite(scroller.scrollTop)
        || typeof scroller.node?.scrollTo !== 'function') {
        resolve(null)
        return
      }
      const height = bottomOverlay ? Math.min(scroller.height, overlay?.top - scroller.top) : scroller.height
      resolve(height > 0 ? { ...scroller, height } : null)
    })
  })
}
