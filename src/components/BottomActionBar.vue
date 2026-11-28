<script setup lang="ts">
import { computed } from 'wevu'

const props = withDefaults(defineProps<{
  bottomInset?: number
  fixed?: boolean
}>(), {
  bottomInset: 0,
  fixed: false,
})

const paddingBottom = computed(() => `calc(21px + ${Math.max(0, props.bottomInset)}px)`)
</script>

<template>
  <view
    class="bottom-action-bar"
    :class="{ 'bottom-action-bar--fixed': fixed }"
    :style="{ paddingBottom }"
  >
    <slot />
  </view>
</template>

<style scoped>
.bottom-action-bar {
  box-sizing: border-box;
  width: 100%;
  padding: 16px 20px 21px;
  background: var(--ps-color-canvas);
}

.bottom-action-bar--fixed {
  position: fixed;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 10;
}
</style>
