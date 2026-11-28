import type { WechatInlineAdUnits, WechatInlineAdViewport } from '../../../platform/wechat/advertising'
import type { AdvertisingPage } from '../index'
import type { InlineAdLayoutChange } from './inline-ad-host'
import { getCurrentInstance, nextTick, onHide, onReady, onResize, onShow, onUnload, ref, shallowRef, watch } from 'wevu'
import { getWechatInlineAdUnit } from '../../../platform/wechat/advertising'
import { wechatInlineAdUnits } from '../../../platform/wechat/advertising-config'
import { readWechatInlineAdScroller } from '../../../platform/wechat/advertising-scroll'
import { speedTestHome } from '../../../platform/wechat/speed-test-runtime'
import { getInlineAdScrollTarget } from './inline-ad-host'

export function useInlineAdPlacement(
  page: AdvertisingPage,
  scrollSelector: string,
  readLayout: () => unknown,
  { adUnitIds = wechatInlineAdUnits, readBottomOverlay }: {
    adUnitIds?: WechatInlineAdUnits
    readBottomOverlay?: () => string | undefined
  } = {},
) {
  const enabled = import.meta.env.PLATFORM === 'weapp' && !!getWechatInlineAdUnit(page, adUnitIds)
  const viewport = shallowRef<WechatInlineAdViewport | null>(null)
  const layoutRevision = ref(0)
  const speedTestActive = ref(false)
  const operationActive = ref(false)
  let activeOperations = 0
  let visible = false
  let viewportRevision = 0
  let scroller: WechatMiniprogram.ScrollViewContext | null = null
  let stopSpeedTest: (() => void) | undefined

  function updateAnchor() {
    if (visible) {
      layoutRevision.value += 1
    }
  }

  const placement = {
    enabled,
    adUnitIds,
    scrollEvent: enabled ? 'onInlineAdScroll' : '',
    scrollSelector,
    viewport,
    layoutRevision,
    speedTestActive,
    operationActive,
    updateAnchor,
    async runOperation<Result>(action: () => Promise<Result>): Promise<Result> {
      if (!enabled) {
        return action()
      }
      activeOperations += 1
      operationActive.value = true
      try {
        return await action()
      }
      finally {
        operationActive.value = --activeOperations > 0
      }
    },
    restoreScroll(change: InlineAdLayoutChange) {
      const target = getInlineAdScrollTarget(change)
      if (visible && target !== null) {
        scroller?.scrollTo({ top: target, animated: false })
      }
    },
  }

  if (!enabled) {
    return placement
  }

  const instance = getCurrentInstance() as ReturnType<typeof getCurrentInstance> & { onInlineAdScroll?: () => void }

  async function measureViewport() {
    const revision = ++viewportRevision
    await (instance?.$wevu?.proxy.$nextTick() ?? nextTick())
    if (!visible || revision !== viewportRevision) {
      return
    }
    const bounds = await readWechatInlineAdScroller(scrollSelector, readBottomOverlay?.())
    if (!visible || revision !== viewportRevision) {
      return
    }
    scroller = bounds?.node ?? null
    viewport.value = bounds ? { top: bounds.top, height: bounds.height } : null
  }

  function syncSpeedTest(snapshot: ReturnType<typeof speedTestHome.getSnapshot>) {
    speedTestActive.value = snapshot.state.status === 'running'
  }

  function hide() {
    visible = false
    viewportRevision += 1
    viewport.value = null
    scroller = null
    stopSpeedTest?.()
    stopSpeedTest = undefined
  }

  if (instance) {
    instance.onInlineAdScroll = updateAnchor
  }
  watch(readLayout, updateAnchor)
  if (readBottomOverlay) {
    watch(readBottomOverlay, measureViewport)
  }
  onShow(() => {
    visible = true
    syncSpeedTest(speedTestHome.getSnapshot())
    stopSpeedTest ??= speedTestHome.subscribe(syncSpeedTest)
    void measureViewport()
  })
  onReady(measureViewport)
  onResize(measureViewport)
  onHide(hide)
  onUnload(() => {
    hide()
    if (instance) {
      delete instance.onInlineAdScroll
    }
  })

  return placement
}
