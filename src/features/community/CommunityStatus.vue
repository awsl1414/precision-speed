<script setup lang="ts">
defineProps<{
  title: string
  description?: string
  action?: string
  panel?: boolean
  icon?: 'discussion' | 'error'
}>()

const emit = defineEmits<{
  action: []
}>()
</script>

<template>
  <view class="community-status" :class="{ 'community-status--panel': panel, 'community-status--with-icon': icon }">
    <view v-if="icon" class="community-status__icon" :class="`community-status__icon--${icon}`" aria-hidden="true" />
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

.community-status--panel {
  gap: 16px;
  padding: 24px 12px 20px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.community-status__icon {
  width: 30px;
  height: 30px;
  background-repeat: no-repeat;
  background-position: center;
  background-size: contain;
}

.community-status__icon--discussion {
  background-image: url('./status-discussion.svg');
}

.community-status__icon--error {
  background-image: url('./status-error.svg');
}

.community-status__title {
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--ps-color-text);
}

.community-status--panel .community-status__title {
  font-size: 20px;
  font-weight: 700;
  line-height: 28px;
}

.community-status--with-icon .community-status__title {
  font-size: 22px;
  line-height: 30px;
}

.community-status__description {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-status__action {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fit-content;
  max-width: 100%;
  min-height: 44px;
  padding: 8px 20px;
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 26px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.community-status--panel .community-status__action {
  min-width: min(166px, 100%);
  margin-top: 6px;
}

.community-status__action::after {
  border: 0;
}
</style>
