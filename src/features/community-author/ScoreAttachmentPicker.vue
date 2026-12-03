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
  /** 附件当前不可随帖发布时的说明；选择器在列表上方只说一次，不逐项重复。 */
  notice?: string
}>()

const emit = defineEmits<{
  close: []
  select: [id: string]
  speed: []
  retry: []
}>()

const noRecords = computed(() => !props.readFailed && props.records.length === 0)
</script>

<template>
  <ActionOverlay
    open
    kind="sheet"
    long-content
    :title="noRecords ? '选择测速记录 · 暂无记录' : '选择测速记录'"
    :description="records.length ? '选择一条自己的成功测速记录。延迟为请求延迟。' : ''"
    :bottom-inset="bottomInset"
    :top-inset="topInset"
    :close-label="readFailed ? '返回草稿' : undefined"
    :confirm-label="readFailed ? '重试读取' : undefined"
    confirm-tone="outline"
    @close="emit('close')"
    @confirm="emit('retry')"
  >
    <text v-if="notice" class="score-picker__notice" role="alert">{{ notice }}</text>
    <view v-if="readFailed" class="score-picker__empty score-picker__empty--error">
      <text role="alert">暂未读取本机测速历史</text>
      <text class="score-picker__hint">可重试读取，或返回继续编辑草稿。</text>
    </view>
    <view v-else-if="noRecords" class="score-picker__empty">
      <text>还没有可附加的测速记录</text>
      <text class="score-picker__hint">完成一次成功测速后，可以在发帖时选择成绩。去测速后，可从社区的发帖入口继续此草稿。</text>
      <button class="score-picker__speed" @tap="emit('speed')">去测速</button>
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

.score-picker__notice {
  display: block;
  margin-top: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-warning);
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

.score-picker__speed {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 190px;
  max-width: 100%;
  min-height: 46px;
  padding: 8px 12px;
  margin: 14px auto 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 24px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.score-picker__speed::after {
  border: 0;
}
</style>
