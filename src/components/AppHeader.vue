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

/*
 * 标题吃掉剩余宽度后必须单行省略。含 `overflow-wrap: anywhere` 时标题会被压成
 * 一字一行的竖排（发帖页「发布帖子」即如此）：允许逐字断行等于放弃单行省略。
 */
.app-header__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 28px;
  font-weight: 700;
  line-height: 36px;
  color: var(--ps-color-text);
  white-space: nowrap;
}

.app-header__title--secondary {
  font-size: 22px;
  line-height: 30px;
}

/*
 * 动作区按自身内容占宽，不被标题压缩：`nowrap` 同时让按钮内的文字
 * （发帖页「我的发帖」）不逐字换行成方块。标题过长时由标题省略，而不是挤动作。
 */
.app-header__actions {
  flex: none;
  white-space: nowrap;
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
