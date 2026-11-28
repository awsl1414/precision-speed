<script setup lang="ts">
defineProps<{
  title: string
  description?: string
  action?: string
  icon?: 'flag' | 'check' | 'shield'
}>()

const emit = defineEmits<{ action: [] }>()
</script>

<template>
  <view class="moderation-status">
    <image v-if="icon === 'shield'" class="moderation-status__icon" src="/features/identity/login-shield.png" mode="aspectFit" aria-hidden="true" />
    <text v-else-if="icon" class="moderation-status__mark" aria-hidden="true">{{ icon === 'flag' ? '⚐' : '✓' }}</text>
    <text class="moderation-status__title" aria-live="polite">{{ title }}</text>
    <text v-if="description" class="moderation-status__description">{{ description }}</text>
    <button v-if="action" class="moderation-status__action" @tap="emit('action')">{{ action }}</button>
  </view>
</template>

<style scoped>
.moderation-status {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
  align-items: center;
  justify-content: center;
  min-height: 178px;
  padding: 18px 16px;
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.moderation-status__icon,
.moderation-status__mark {
  width: 37px;
  height: 37px;
  font-size: 27px;
  line-height: 37px;
  color: var(--ps-color-accent);
}

.moderation-status__title {
  font-size: 21px;
  font-weight: 700;
  line-height: 1.4;
}

.moderation-status__description {
  font-size: 14px;
  line-height: 1.5;
  color: var(--ps-color-muted);
}

.moderation-status__action {
  min-width: 166px;
  min-height: 44px;
  padding: 0 14px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 42px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.moderation-status__action::after {
  border: 0;
}
</style>
