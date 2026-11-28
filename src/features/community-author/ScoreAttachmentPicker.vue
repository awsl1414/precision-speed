<script setup lang="ts">
import type { ScoreAttachmentView } from './score-attachment'
import { computed } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import ScoreAttachmentCard from './ScoreAttachmentCard.vue'

const props = defineProps<{
  records: readonly ScoreAttachmentView[]
  readFailed: boolean
  selectedId?: string
  bottomInset: number
  topInset: number
}>()

const emit = defineEmits<{
  close: []
  select: [id: string]
  speed: []
  retry: []
}>()

const actionLabel = computed(() => props.readFailed ? '重试读取' : props.records.length ? undefined : '去测速')

function takeAction() {
  if (props.readFailed) {
    emit('retry')
  }
  else if (!props.records.length) {
    emit('speed')
  }
}
</script>

<template>
  <ActionOverlay
    open
    kind="sheet"
    title="选择测速记录"
    :description="records.length ? '附上一次自己的成功测速。延迟为请求延迟。' : ''"
    :bottom-inset="bottomInset"
    :top-inset="topInset"
    :close-label="actionLabel ? '返回草稿' : undefined"
    :confirm-label="actionLabel"
    :confirm-tone="readFailed ? 'outline' : 'primary'"
    @close="emit('close')"
    @confirm="takeAction"
  >
    <view v-if="readFailed" class="score-picker__empty score-picker__empty--error">
      <text role="alert">暂未读取本机测速历史</text>
      <text class="score-picker__hint">可重试读取，或返回继续编辑草稿。</text>
    </view>
    <view v-else-if="!records.length" class="score-picker__empty">
      <text>还没有可附加的测速记录</text>
      <text class="score-picker__hint">只可选择节点和测速口径已开放接收的本机成功记录。去测速后，可从社区的发帖入口继续此草稿。</text>
    </view>
    <view v-else class="score-picker__records">
      <button
        v-for="record in records"
        :key="record.id"
        class="score-picker__record"
        :class="{ 'score-picker__record--selected': record.id === selectedId }"
        :aria-pressed="record.id === selectedId"
        @tap="emit('select', record.id)"
      >
        <ScoreAttachmentCard :record="record" />
      </button>
    </view>
  </ActionOverlay>
</template>

<style scoped>
.score-picker__records {
  display: grid;
  gap: 8px;
  margin-top: 10px;
}

.score-picker__record {
  box-sizing: border-box;
  width: 100%;
  padding: 0;
  margin: 0;
  color: var(--ps-color-text);
  text-align: left;
  white-space: normal;
  background: var(--ps-color-panel);
  border: 1px solid transparent;
  border-radius: 14px;
}

.score-picker__record::after {
  border: 0;
}

.score-picker__record--selected {
  border-color: var(--ps-color-accent);
}

.score-picker__empty {
  padding: 12px 6px 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 24px;
  text-align: center;
}

.score-picker__empty--error {
  padding-right: 0;
  padding-left: 0;
  text-align: left;
}

.score-picker__hint {
  display: block;
  margin-top: 8px;
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ps-color-muted);
}
</style>
