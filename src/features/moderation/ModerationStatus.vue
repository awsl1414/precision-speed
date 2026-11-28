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
  <view class="moderation-status" :class="{ 'moderation-status--summary': icon }">
    <image v-if="icon === 'shield'" class="moderation-status__icon" src="/features/identity/login-shield.png" mode="aspectFit" aria-hidden="true" />
    <image v-else-if="icon === 'flag'" class="moderation-status__icon" src="/features/moderation/flag.png" mode="aspectFit" aria-hidden="true" />
    <image v-else-if="icon === 'check'" class="moderation-status__icon" src="/features/moderation/check.png" mode="aspectFit" aria-hidden="true" />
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
  gap: 6px;
  align-items: flex-start;
  padding: 12px 15px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.moderation-status--summary {
  gap: 8px;
  align-items: center;
  min-height: 222px;
  padding: 26px 16px 11px;
  text-align: center;
}

.moderation-status__icon {
  width: 30px;
  height: 30px;
  margin-bottom: 4px;
}

.moderation-status__title {
  max-width: 100%;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.moderation-status--summary .moderation-status__title {
  font-size: 22px;
}

.moderation-status__description {
  max-width: 100%;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.moderation-status--summary .moderation-status__description {
  display: flex;
  align-items: center;
  min-height: 46px;
}

.moderation-status__action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 104px;
  max-width: 100%;
  min-height: 44px;
  padding: 8px;
  margin: 2px 0 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
  white-space: normal;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.moderation-status--summary .moderation-status__action {
  width: 166px;
  font-size: 14px;
}

.moderation-status__action::after {
  border: 0;
}
</style>
