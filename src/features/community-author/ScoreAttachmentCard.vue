<script setup lang="ts">
import type { ScoreAttachmentView } from './score-attachment'
import { computed } from 'wevu'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { formatScoreAttachmentByline, scoreAttachmentReadingsNote, scoreAttachmentSourceLabel } from '../community/score-attachment'

const props = defineProps<{
  record: ScoreAttachmentView
  preview?: boolean
  /** 附件当前不可随帖发布时的说明；草稿摘要与发布确认用它提醒，而不是只等提交被拒。 */
  unavailable?: string
}>()

// 抽屉行与草稿摘要都先给「节点 · 网络」（T29 C4 采信 §60 的节点行）：用户要挑的是
// 哪一次测速，节点与网络比时刻更有辨识度，只有时刻的同天记录长得完全一样。
// 预览再加来源（T29 C5），与帖子详情的「来源 · 节点 · 网络」保持同一顺序。
const byline = computed(() => formatScoreAttachmentByline({
  ...(props.preview ? { source: scoreAttachmentSourceLabel } : {}),
  nodeLabel: props.record.nodeLabel,
  network: props.record.network,
}))
</script>

<template>
  <view class="score-attachment">
    <text class="score-attachment__byline">{{ byline }}</text>
    <text v-if="record.completedAt" class="score-attachment__detail">{{ record.completedAt }}</text>
    <text v-if="unavailable" class="score-attachment__detail score-attachment__unavailable">{{ unavailable }}</text>
    <SpeedMetrics
      :download="record.metrics.download"
      :upload="record.metrics.upload"
      :latency="record.metrics.latency"
    />
    <text v-if="preview" class="score-attachment__detail score-attachment__note">{{ scoreAttachmentReadingsNote }}</text>
  </view>
</template>

<style scoped>
.score-attachment {
  padding: 10px 12px 2px;
  color: var(--ps-color-text);
  background: var(--ps-color-panel);
  border-radius: 14px;
}

.score-attachment__byline {
  display: block;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.score-attachment__detail {
  display: block;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.score-attachment__note {
  padding-bottom: 10px;
}

.score-attachment__unavailable {
  color: var(--ps-color-warning);
}
</style>
