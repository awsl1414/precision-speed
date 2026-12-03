<script setup lang="ts">
import type { WindowLayout } from '../../platform/wechat/window-layout.ts'
import { isTapGesture, tapPoint } from './tap-gesture.ts'

defineProps<{
  images: readonly { localImageId: string, path?: string }[]
  index: number
  layout: WindowLayout
  restrictChanges?: boolean
  editable?: boolean
  replaceable?: boolean
}>()
const emit = defineEmits<{ close: [], change: [index: number], cover: [], remove: [], replace: [] }>()

// 点击图片区返回，但 swiper 横向滑动结束同样会派发 tap，
// 因此记录落点位移，位移超过容差（=滑动/拖拽）就不当作点击。
let pressPoint: ReturnType<typeof tapPoint>

function rememberPress(event: WechatMiniprogram.TouchEvent) {
  pressPoint = tapPoint(event.touches[0])
}

function closeWhenTapped(event: WechatMiniprogram.TouchEvent) {
  if (isTapGesture(pressPoint, tapPoint(event.changedTouches[0]))) {
    emit('close')
  }
  pressPoint = undefined
}
</script>

<template>
  <view class="compose-image-preview ps-theme">
    <view
      class="compose-image-preview__top"
      :style="{ paddingTop: `${layout.statusBarHeight}px`, paddingRight: `${layout.headerRightInset}px` }"
    >
      <text class="compose-image-preview__count">{{ index + 1 }} / {{ images.length }}</text>
      <button
        class="compose-image-preview__close"
        aria-label="关闭预览"
        hover-class="compose-image-preview__close--pressed"
        @tap="emit('close')"
      >
        ×
      </button>
      <button
        v-if="editable"
        class="compose-image-preview__delete"
        @tap="emit('remove')"
      >
        删除
      </button>
    </view>
    <view class="compose-image-preview__body">
      <swiper
        class="compose-image-preview__swiper"
        :current="index"
        @change="emit('change', $event.detail.current)"
        @touchstart="rememberPress"
        @touchend="closeWhenTapped"
      >
        <swiper-item v-for="image in images" :key="image.localImageId">
          <image v-if="image.path" class="compose-image-preview__image" :src="image.path" mode="aspectFit" />
        </swiper-item>
      </swiper>
    </view>
    <view
      v-if="editable"
      class="compose-image-preview__footer"
      :style="{ paddingBottom: `calc(12px + ${Math.max(0, layout.bottomInset)}px)` }"
    >
      <button v-if="replaceable" class="compose-image-preview__replace" @tap="emit('replace')">
        更换图片
      </button>
      <button v-if="!restrictChanges" class="compose-image-preview__cover" :disabled="index === 0" @tap="emit('cover')">
        {{ index === 0 ? '当前主图' : '设为主图' }}
      </button>
    </view>
  </view>
</template>

<style scoped>
/* 浮层留在页面渲染树内：主题变量定义在 page 上，移出页面（例如 root-portal）后
   var(--ps-color-*) 全部失效，背景会变成透明而下层内容透出。 */
.compose-image-preview {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  background: var(--ps-color-canvas);
}

/* 顶行占导航栏高度带：右侧按微信胶囊预留 headerRightInset，计数用绝对定位保持屏幕居中。
   若改用 grid 的三列，微信 button 会撑满 1fr 列，点击区变大且文案压到胶囊下面。
   计数写在按钮之前：它横跨整行，排在后面会挡住关闭和删除的点击。 */
.compose-image-preview__top {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding-left: var(--ps-page-gutter);
}

.compose-image-preview__close,
.compose-image-preview__delete {
  flex: none;
  margin: 0;
  background: transparent;
}

.compose-image-preview__close::after,
.compose-image-preview__delete::after {
  border: 0;
}

.compose-image-preview__close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;

  /* 与 ActionOverlay 的关闭按钮同字号；改用 flex 居中，避免 line-height 让 × 偏左上。 */
  font-size: 23px;
  line-height: 1;
  color: var(--ps-color-text);
  background: var(--ps-color-neutral);
  border-radius: 22px;
}

.compose-image-preview__close--pressed {
  background: var(--ps-color-accent-soft);
}

.compose-image-preview__count {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 44px;
  color: var(--ps-color-text);
  text-align: center;
  pointer-events: none;
}

.compose-image-preview__delete {
  width: fit-content;
  min-height: 44px;
  padding: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 44px;
  color: var(--ps-color-alert);
}

.compose-image-preview__body {
  display: flex;
  flex: 1;
  flex-direction: column;
  justify-content: center;
  min-height: 0;
  padding: 20px var(--ps-page-gutter) 0;
}

.compose-image-preview__swiper {
  flex: 1 1 auto;
  width: 100%;
  height: 0;
  max-height: calc(100vw - var(--ps-page-gutter) - var(--ps-page-gutter));
  overflow: hidden;
  background: var(--ps-color-panel);
  border-radius: 16px;
}

.compose-image-preview__image {
  width: 100%;
  height: 100%;
}

.compose-image-preview__footer {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: flex-end;
  padding-top: 12px;
  padding-right: var(--ps-page-gutter);
  padding-left: var(--ps-page-gutter);
}

.compose-image-preview__footer button {
  /* 微信内置 button 默认 width: 184px，不显式覆盖会把次级按钮拉成整行。 */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fit-content;
  min-height: 46px;
  padding: 10px 20px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 24px;
  text-align: center;
  border-radius: 10px;
}

.compose-image-preview__footer button::after {
  border: 0;
}

.compose-image-preview__replace {
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
}

.compose-image-preview__cover {
  color: var(--ps-color-on-primary);
  background: var(--ps-color-primary);
}

.compose-image-preview__cover[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
