<script setup lang="ts">
import type { HistoryDeleteConfirmation } from '../index'
import { computed } from 'wevu'

const props = defineProps<{
  confirmation: HistoryDeleteConfirmation
  busy: boolean
  bottomInset: number
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const title = computed(() => props.confirmation === 'withdraw' ? '删除并撤回' : '删除测速记录')
const description = computed(() => props.confirmation === 'withdraw'
  ? '这条成绩已公开。确认后将移除本机记录，并同步撤回公开成绩。'
  : '删除后，这条记录将从当前设备的测速历史中移除。')
const confirmLabel = computed(() => props.confirmation === 'withdraw' ? '删除并撤回' : '删除记录')

function close() {
  if (!props.busy) {
    emit('close')
  }
}

function stopTouchMove() {}
</script>

<template>
  <view class="history-delete">
    <view class="history-delete__backdrop" aria-hidden="true" @tap="close" @touchmove.stop="stopTouchMove" />
    <scroll-view
      class="history-delete__panel"
      scroll-y
      enhanced
      :show-scrollbar="false"
      aria-role="dialog"
      :aria-label="title"
      aria-modal="true"
      :aria-busy="busy"
    >
      <view class="history-delete__content" :style="{ paddingBottom: `calc(20px + ${bottomInset}px)` }">
        <view class="history-delete__header">
          <text class="history-delete__title">{{ title }}</text>
          <button
            class="history-delete__close"
            aria-label="关闭"
            :disabled="busy"
            @tap="close"
          >
            ×
          </button>
        </view>
        <text class="history-delete__description">{{ description }}</text>
        <view class="history-delete__actions">
          <button class="history-delete__button history-delete__cancel" :disabled="busy" @tap="close">
            取消
          </button>
          <button class="history-delete__button history-delete__confirm" :disabled="busy" @tap="emit('confirm')">
            {{ confirmLabel }}
          </button>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.history-delete {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}

.history-delete__backdrop {
  position: absolute;
  inset: 0;
  background: var(--ps-color-text);
  opacity: 0.37;
}

.history-delete__panel {
  position: relative;
  max-height: calc(100% - 20px);
  overflow: hidden;
  background: var(--ps-color-surface);
  border-radius: 20px 20px 0 0;
}

.history-delete__content {
  padding: 12px var(--ps-page-gutter) 20px;
}

.history-delete__header,
.history-delete__actions {
  display: flex;
  gap: 16px;
  align-items: center;
}

.history-delete__title {
  flex: 1;
  min-width: 0;
  font-size: 23px;
  font-weight: 700;
  line-height: 1.35;
}

.history-delete__description {
  display: flex;
  align-items: center;
  min-height: 56px;
  margin: 16px 0 26px;
  font-size: 14px;
  line-height: 21px;
  color: var(--ps-color-muted);
}

.history-delete__close,
.history-delete__button {
  box-sizing: border-box;
  min-height: 44px;
  margin: 0;
  font-weight: 700;
}

.history-delete__close::after,
.history-delete__button::after {
  border: 0;
}

.history-delete__close {
  flex: 0 0 44px;
  padding: 0;
  font-size: 23px;
  line-height: 44px;
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
  border-radius: 50%;
}

.history-delete__button {
  flex: 1;
  min-width: 0;
  padding: 10px 8px;
  font-size: 14px;
  line-height: 24px;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
  white-space: normal;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-delete__confirm {
  color: var(--ps-color-alert);
}

.history-delete__button[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
