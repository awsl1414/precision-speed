<script setup lang="ts">
defineProps<{
  kind: 'empty' | 'error' | 'retry-delete'
  title: string
  description: string
  action: string
  actionDisabled?: boolean
}>()

const emit = defineEmits<{
  action: []
}>()
</script>

<template>
  <view class="history-status" :class="{ 'history-status--error': kind === 'error' }">
    <view
      v-if="kind !== 'error'"
      class="history-status__icon"
      :class="{ 'history-status__icon--error': kind === 'retry-delete' }"
      aria-hidden="true"
    />
    <text class="history-status__title">{{ title }}</text>
    <text class="history-status__description">{{ description }}</text>
    <button class="history-status__action" :disabled="actionDisabled" @tap="emit('action')">
      {{ action }}
    </button>
  </view>
</template>

<style scoped>
.history-status {
  display: flex;
  flex-direction: column;
  gap: 20px;
  align-items: center;
  padding: 26px 16px 11px;
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.history-status__icon {
  width: 28px;
  height: 28px;
  background: url('./history-clock.png') center / contain no-repeat;
}

.history-status__icon--error {
  width: 30px;
  height: 30px;
  background-image: url('./history-alert.png');
}

.history-status__title {
  font-size: 22px;
  font-weight: 700;
  line-height: 30px;
}

.history-status__description {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.history-status__action {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 166px;
  max-width: 100%;
  min-height: 44px;
  padding: 10px 12px;
  margin: 2px 0 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-status__action::after {
  border: 0;
}

.history-status__action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}

.history-status--error {
  gap: 10px;
  align-items: flex-start;
  padding: 13px 15px 15px;
  text-align: left;
}

.history-status--error .history-status__title {
  font-size: 17px;
  line-height: 28px;
}

.history-status--error .history-status__description {
  line-height: 24px;
}

.history-status--error .history-status__action {
  width: 94px;
  font-size: 13px;
}
</style>
