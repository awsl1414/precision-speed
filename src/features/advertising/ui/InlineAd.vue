<script setup lang="ts">
import type { WechatInlineAdUnits, WechatInlineAdViewport } from '../../../platform/wechat/advertising'
import type { AdvertisingPage } from '../index'
import type { InlineAdLayoutChange, InlineAdView } from './inline-ad-host'
import { getCurrentInstance, nextTick, onDetached, onHide, onReady, onResize, onShow, ref, shallowRef, useSelectorQuery, watch } from 'wevu'
import { getWechatInlineAdUnit, readWechatInlineAdEvent } from '../../../platform/wechat/advertising'
import { readWechatInlineAdScroller } from '../../../platform/wechat/advertising-scroll'
import { createInlineAdHost, createInlineAdLayoutTracker } from './inline-ad-host'

const props = defineProps<{
  page: AdvertisingPage
  adUnitIds?: WechatInlineAdUnits
  contentReady: boolean
  validItemCount?: number
  hasPendingImageRetry?: boolean
  operationActive: boolean
  speedTestActive: boolean
  viewport: WechatInlineAdViewport | null
  layoutRevision?: number
  scrollSelector?: string
}>()

const emit = defineEmits<{
  layoutchange: [change: InlineAdLayoutChange]
}>()

const unitId = import.meta.env.PLATFORM === 'weapp' ? getWechatInlineAdUnit(props.page, props.adUnitIds) : ''
const host = createInlineAdHost(props.page)
const trackLayout = createInlineAdLayoutTracker()
const query = useSelectorQuery()
const instance = getCurrentInstance()
const view = shallowRef<InlineAdView>({ requestId: null, visible: false })
const height = ref(0)
let ready = false
let pageVisible = true
let measuring = false
let revision = 0

function render(next: InlineAdView): boolean {
  const changed = view.value.requestId !== next.requestId || view.value.visible !== next.visible
  if (changed) {
    view.value = next
  }
  return changed
}

function viewTick() {
  // 实例的 $nextTick 等待宿主提交，避免复测到上一次显示状态的高度。
  return instance?.$wevu?.proxy.$nextTick() ?? nextTick()
}

function readRects(): Promise<(WechatMiniprogram.BoundingClientRectCallbackResult | null)[]> {
  const selector = query()
  if (!selector) {
    return Promise.resolve([])
  }
  selector.select('.inline-ad').boundingClientRect()
  selector.select('.inline-ad__material').boundingClientRect()
  return new Promise(resolve => selector.exec(resolve))
}

async function measure() {
  measuring = true
  try {
    for (;;) {
      const sampledRevision = revision
      let rects: Awaited<ReturnType<typeof readRects>> = []
      try {
        await viewTick()
        if (!ready || !pageVisible) {
          return
        }
        rects = await readRects()
      }
      catch {}
      if (!ready || !pageVisible) {
        return
      }
      if (sampledRevision !== revision) {
        continue
      }

      const [rect, material] = rects
      const bounds = props.viewport
      const viewport = bounds && rect && Number.isFinite(rect.top - bounds.top)
        && Number.isFinite(bounds.height) && bounds.height > 0
        ? { anchorTop: rect.top - bounds.top, height: bounds.height }
        : null
      if (render(host.measure(viewport, unitId))) {
        continue
      }

      const measuredHeight = view.value.visible && material && Number.isFinite(material.height) ? material.height : 0
      const anchorTop = viewport?.anchorTop ?? null
      const scroller = props.scrollSelector && measuredHeight !== height.value && anchorTop !== null && anchorTop < 0
        ? await readWechatInlineAdScroller(props.scrollSelector)
        : null
      if (!ready || !pageVisible) {
        return
      }
      if (sampledRevision !== revision) {
        continue
      }

      const layout = trackLayout(measuredHeight, anchorTop)
      if (layout) {
        // 滚动容器会在缩短时自动钳制偏移，先读取原偏移，再提交高度并还原阅读位置。
        height.value = measuredHeight
        await viewTick()
        emit('layoutchange', scroller ? { ...layout, scrollTopBefore: scroller.scrollTop } : layout)
      }

      if (sampledRevision === revision) {
        return
      }
    }
  }
  finally {
    measuring = false
  }
}

function scheduleMeasure() {
  revision += 1
  if (unitId && ready && pageVisible && !measuring) {
    void measure()
  }
}

function syncContext() {
  render(host.updateContext({
    contentReady: pageVisible && !!props.viewport && props.contentReady,
    validItemCount: props.validItemCount,
    hasPendingImageRetry: props.hasPendingImageRetry,
    operationActive: props.operationActive,
    speedTestActive: props.speedTestActive,
  }))
  scheduleMeasure()
}

function onNativeEvent(event: WechatMiniprogram.CustomEvent) {
  if (!ready) {
    return
  }
  const type = readWechatInlineAdEvent(event.type)
  const requestId = Number(event.currentTarget?.dataset?.requestId)
  const next = type && host.handlePlatformEvent(type, requestId)
  if (next) {
    render(next)
    scheduleMeasure()
  }
}

watch(() => [
  props.contentReady,
  props.validItemCount,
  props.hasPendingImageRetry,
  props.operationActive,
  props.speedTestActive,
  props.viewport,
], syncContext)
watch(() => props.layoutRevision, scheduleMeasure)

onReady(() => {
  ready = true
  syncContext()
})
onShow(() => {
  pageVisible = true
  syncContext()
})
onHide(() => {
  pageVisible = false
  syncContext()
})
onResize(scheduleMeasure)
onDetached(() => {
  ready = false
})
</script>

<template>
  <view v-if="unitId" class="inline-ad" :style="{ height: `${height}px` }">
    <view v-if="view.requestId !== null" class="inline-ad__material" :hidden="!view.visible">
      <ad-custom
        :unit-id="unitId"
        :data-request-id="view.requestId"
        @load="onNativeEvent"
        @error="onNativeEvent"
        @close="onNativeEvent"
        @hide="onNativeEvent"
      />
    </view>
  </view>
</template>

<json>
{
  "options": { "virtualHost": true }
}
</json>

<style scoped>
.inline-ad {
  width: 100%;
  overflow: hidden;
}
</style>
