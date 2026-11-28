<script setup lang="ts">
import type { WindowLayout } from '../../platform/wechat/window-layout.ts'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'

defineProps<{
  images: readonly { localImageId: string, path?: string }[]
  index: number
  layout: WindowLayout
  restrictChanges?: boolean
  editable?: boolean
  replaceable?: boolean
}>()
const emit = defineEmits<{ close: [], change: [index: number], cover: [], remove: [], replace: [] }>()
</script>

<template>
  <root-portal>
    <view class="ps-theme compose-image-preview">
      <AppHeader title="图片预览" :layout="layout" show-back @back="emit('close')" />
      <view class="compose-image-preview__body">
        <swiper class="compose-image-preview__swiper" :current="index" @change="emit('change', $event.detail.current)">
          <swiper-item v-for="image in images" :key="image.localImageId">
            <image v-if="image.path" class="compose-image-preview__image" :src="image.path" mode="aspectFit" />
          </swiper-item>
        </swiper>
        <text class="compose-image-preview__position">第 {{ index + 1 }} 张，共 {{ images.length }} 张</text>
      </view>
      <BottomActionBar v-if="editable" :bottom-inset="layout.bottomInset">
        <view class="compose-image-preview__actions">
          <button v-if="!restrictChanges" class="community-primary" :disabled="index === 0" @tap="emit('cover')">
            {{ index === 0 ? '当前首图' : '设为首图' }}
          </button>
          <button v-if="replaceable" class="community-primary" @tap="emit('replace')">
            更换图片
          </button>
          <button class="community-more compose-image-preview__remove" @tap="emit('remove')">
            移除图片
          </button>
        </view>
      </BottomActionBar>
    </view>
  </root-portal>
</template>

<style scoped>
@import '../community/read.wxss';

.compose-image-preview {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  background: var(--ps-color-canvas);
}

.compose-image-preview__body {
  flex: 1;
  min-height: 0;
  padding: 20px var(--ps-page-gutter) 0;
}

.compose-image-preview__swiper {
  height: calc(100% - 38px);
  max-height: calc(100vw - var(--ps-page-gutter) - var(--ps-page-gutter));
  overflow: hidden;
  background: var(--ps-color-panel);
  border-radius: 12px;
}

.compose-image-preview__image {
  width: 100%;
  height: 100%;
}

.compose-image-preview__position {
  display: block;
  margin-top: 8px;
  font-size: 13px;
  color: var(--ps-color-muted);
  text-align: center;
}

.compose-image-preview__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.compose-image-preview__actions button {
  flex: 1 1 100px;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  white-space: normal;
}

.compose-image-preview__remove {
  color: var(--ps-color-alert);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-image-preview__actions button[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
