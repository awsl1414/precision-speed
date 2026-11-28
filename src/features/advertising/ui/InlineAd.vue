<script setup lang="ts">
import type { WechatInlineAdUnits, WechatInlineAdViewport } from '../../../platform/wechat/advertising'
import type { AdvertisingPage } from '../index'
import type { InlineAdLayoutChange, InlineAdView } from './inline-ad-host'
import { getCurrentInstance, nextTick, onDetached, onHide, onReady, onResize, onShow, shallowRef, useBoundingClientRect, watch } from 'wevu'
import { getWechatInlineAdUnit, readWechatInlineAdEvent } from '../../../platform/wechat/advertising'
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
}>()

const emit = defineEmits<{
  layoutchange: [change: InlineAdLayoutChange]
}>()

const unitId = import.meta.env.PLATFORM === 'weapp' ? getWechatInlineAdUnit(props.page, props.adUnitIds) : ''
const host = createInlineAdHost(props.page)
const trackLayout = createInlineAdLayoutTracker()
const readRect = useBoundingClientRect()
const instance = getCurrentInstance()
const view = shallowRef<InlineAdView>({ requestId: null, visible: false })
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

async function measure() {
  measuring = true
  try {
    for (;;) {
      const sampledRevision = revision
      let rect: Awaited<ReturnType<typeof readRect>> = null
      try {
        // 实例的 $nextTick 等待宿主提交，避免复测到上一次显示状态的高度。
        await (instance?.$wevu?.proxy.$nextTick() ?? nextTick())
        if (!ready || !pageVisible) {
          return
        }
        rect = await readRect('.inline-ad')
      }
      catch {}
      if (!ready || !pageVisible) {
        return
      }
      if (sampledRevision !== revision) {
        continue
      }

      const bounds = props.viewport
      const viewport = bounds && rect && Number.isFinite(rect.top - bounds.top)
        && Number.isFinite(bounds.height) && bounds.height > 0
        ? { anchorTop: rect.top - bounds.top, height: bounds.height }
        : null
      const height = rect && Number.isFinite(rect.height) ? Math.max(0, rect.height) : 0
      const layout = trackLayout(height, viewport?.anchorTop ?? null)
      if (layout) {
        emit('layoutchange', layout)
      }

      if (!render(host.measure(viewport, unitId))) {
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
  <view v-if="unitId" class="inline-ad">
    <view v-if="view.requestId !== null" :hidden="!view.visible">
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
}
</style>
