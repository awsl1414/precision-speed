<script setup lang="ts">
import type { WindowLayout } from '../platform/wechat/window-layout'

defineProps<{
  title: string
  layout: WindowLayout
  showBack?: boolean
}>()

const emit = defineEmits<{
  back: []
}>()
</script>

<template>
  <view class="ps-theme app-header" :style="{ paddingTop: `${layout.statusBarHeight}px` }">
    <view
      class="app-header__navigation"
      :style="{ minHeight: `${layout.navigationBarHeight}px`, paddingRight: `${layout.headerRightInset}px` }"
    >
      <button
        v-if="showBack"
        class="app-header__back"
        aria-label="返回"
        hover-class="app-header__back--pressed"
        @tap="emit('back')"
      >
        <image
          class="app-header__back-icon"
          src="/assets/shell/arrow-left.svg"
          mode="aspectFit"
          :aria-hidden="true"
        />
      </button>
      <text class="app-header__title" :class="{ 'app-header__title--secondary': showBack }">{{ title }}</text>
      <view class="app-header__actions">
        <slot name="actions" />
      </view>
    </view>
    <view class="app-header__subtitle">
      <slot name="subtitle" />
    </view>
  </view>
</template>

<style scoped>
@import '../styles/theme.wxss';

.app-header {
  flex: none;
  background: var(--ps-color-canvas);
}

.app-header__navigation {
  display: flex;
  align-items: center;
  padding-left: var(--ps-page-gutter);
}

.app-header__title {
  flex: 1;
  min-width: 0;
  font-size: 28px;
  font-weight: 700;
  line-height: 36px;
  color: var(--ps-color-text);
  overflow-wrap: anywhere;
}

.app-header__title--secondary {
  font-size: 22px;
  line-height: 30px;
}

.app-header__actions {
  flex: none;
}

.app-header__subtitle {
  padding: 0 var(--ps-page-gutter);
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.app-header__back {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  margin: 0 14px 0 -7px;
  background: transparent;
}

.app-header__back::after {
  border: 0;
}

.app-header__back--pressed {
  background: var(--ps-color-accent-soft);
}

.app-header__back-icon {
  width: 20px;
  height: 20px;
}
</style>
