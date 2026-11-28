<script setup lang="ts">
import type { ImageTile } from './read.ts'

defineProps<{
  tiles: readonly ImageTile[]
  evidence?: boolean
}>()
const emit = defineEmits<{
  'open': [imageId: string]
  'image-load': []
  'render-error': [image: { imageId: string, path: string }]
}>()
</script>

<template>
  <view
    v-if="tiles.length"
    class="post-images"
    :class="{ 'post-images--single': tiles.length === 1, 'post-images--evidence': evidence }"
  >
    <button
      v-for="(tile, index) in tiles"
      :key="tile.imageId"
      class="post-images__tile"
      :disabled="tile.status === 'loading' || tile.previewStatus === 'loading'"
      :aria-label="tile.status === 'failed' || tile.previewStatus === 'failed' ? `重试第 ${index + 1} 张图` : `打开第 ${index + 1} 张图`"
      @tap="emit('open', tile.imageId)"
    >
      <image
        v-if="tile.path"
        class="post-images__image"
        :src="tile.path"
        :mode="tiles.length === 1 && !evidence ? 'widthFix' : 'aspectFill'"
        @load="emit('image-load')"
        @error="emit('render-error', { imageId: tile.imageId, path: tile.path })"
      />
      <view v-if="tile.status === 'failed' || tile.previewStatus" class="post-images__message">
        <template v-if="tile.previewStatus === 'loading'">正在打开…</template>
        <template v-else>
          <text v-if="tile.status === 'failed'" class="post-images__failure">图片加载失败</text>
          <text class="post-images__retry">重试</text>
        </template>
      </view>
    </button>
  </view>
</template>

<style scoped>
.post-images {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin: 14px 0 18px;
}

.post-images--single:not(.post-images--evidence) {
  grid-template-columns: minmax(0, 1fr);
}

.post-images__tile {
  position: relative;
  width: 100%;
  min-height: 101px;
  padding: 0;
  margin: 0;
  overflow: hidden;
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.post-images__tile::after {
  border: 0;
}

.post-images__tile[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}

.post-images__image {
  display: block;
  width: 100%;
  height: 101px;
}

.post-images--evidence {
  margin-top: 5px;
}

.post-images--evidence .post-images__tile {
  min-height: 82px;
}

.post-images--evidence .post-images__image {
  height: 82px;
}

.post-images--single:not(.post-images--evidence) .post-images__image {
  height: auto;
}

.post-images__message {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  line-height: 17px;
  background: var(--ps-color-surface);
}

.post-images__retry {
  font-size: 13px;
  font-weight: 700;
  color: var(--ps-color-accent);
}
</style>
