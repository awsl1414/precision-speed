<script setup lang="ts">
import type { ScoreAttachmentView } from './score-attachment'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { scoreAttachmentReadingsNote } from '../community/score-attachment'

const props = defineProps<{
  record: ScoreAttachmentView
  preview?: boolean
  /** 附件当前不可随帖发布时的说明；草稿摘要与发布确认用它提醒，而不是只等提交被拒。 */
  unavailable?: string
}>()

// byline 由投影层给出：选择器用完成时刻区分同一天的多条记录，预览用附件来源。
// 附件快照不含节点与网络（契约第 6 节、D-06），页面不再拼「节点 · 网络」。
</script>

<template>
  <view class="score-attachment">
    <text class="score-attachment__byline">{{ record.byline }}</text>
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
