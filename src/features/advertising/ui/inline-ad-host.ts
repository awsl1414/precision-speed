import type { AdvertisingInput, AdvertisingPage, AdvertisingPlatformEvent, AdvertisingRequest } from '../index.ts'
import { createAdvertisingSession } from '../index.ts'

type Context = Omit<AdvertisingInput, 'viewport'>

export interface InlineAdView {
  readonly requestId: number | null
  readonly visible: boolean
}

export interface InlineAdLayoutChange {
  readonly previousHeight: number
  readonly height: number
  readonly delta: number
  readonly anchorTop: number | null
  readonly scrollTopBefore?: number
}

export function getInlineAdScrollTarget(change: InlineAdLayoutChange): number | null {
  if (change.anchorTop === null || change.anchorTop >= 0 || change.scrollTopBefore === undefined) {
    return null
  }
  return Math.max(0, change.scrollTopBefore + change.delta)
}

export function createInlineAdHost(page: AdvertisingPage) {
  const session = createAdvertisingSession(page)
  let context: Context = { contentReady: false, operationActive: false, speedTestActive: false }
  let viewport: AdvertisingInput['viewport'] = null
  let decision = session.update({ ...context, viewport })
  let request: AdvertisingRequest | null = null

  function getView(): InlineAdView {
    return { requestId: request?.id ?? null, visible: decision.shouldShow }
  }

  return {
    updateContext(nextContext: Context): InlineAdView {
      context = nextContext
      decision = session.update({ ...context, viewport: decision.shouldShow ? viewport : null })
      return getView()
    },
    measure(nextViewport: AdvertisingInput['viewport'], unitId: string): InlineAdView {
      viewport = nextViewport
      decision = session.update({ ...context, viewport })
      if (unitId && decision.canLoad) {
        request = session.beginLoad()
        decision = session.update({ ...context, viewport })
      }
      return getView()
    },
    handlePlatformEvent(type: AdvertisingPlatformEvent['type'], requestId: number): InlineAdView | null {
      if (!request || request.id !== requestId) {
        return null
      }

      if (type === 'loaded') {
        if (decision.status !== 'loading') {
          return null
        }
        // 素材回调比滚动测量先返回时，旧坐标可能让广告插入已读内容。
        session.update({ ...context, viewport: null })
      }
      decision = session.handlePlatformEvent({
        type: type === 'closed' && decision.status === 'loading' ? 'failed' : type,
        request,
      })
      if (decision.status === 'failed' || decision.status === 'closed' || decision.status === 'idle') {
        request = null
      }
      return getView()
    },
  }
}

export function createInlineAdLayoutTracker() {
  let previousHeight = 0
  let previousAnchorTop: number | null = null

  return (height: number, anchorTop: number | null): InlineAdLayoutChange | null => {
    previousAnchorTop = anchorTop ?? previousAnchorTop
    if (height === previousHeight) {
      return null
    }

    const change = { previousHeight, height, delta: height - previousHeight, anchorTop: previousAnchorTop }
    previousHeight = height
    return change
  }
}
