<script setup lang="ts">
defineProps<{
  title: string
  description?: string
  action?: string
}>()

const emit = defineEmits<{
  action: []
}>()
</script>

<template>
  <view class="community-status">
    <text class="community-status__title" aria-live="polite">{{ title }}</text>
    <text v-if="description" class="community-status__description">{{ description }}</text>
    <button v-if="action" class="community-status__action" @tap="emit('action')">
      {{ action }}
    </button>
  </view>
</template>

<style scoped>
.community-status {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  padding: 24px 12px;
  text-align: center;
}

.community-status__title {
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--ps-color-text);
}

.community-status__description {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-status__action {
  min-height: 44px;
  padding: 8px 20px;
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 26px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.community-status__action::after {
  border: 0;
}
</style>
