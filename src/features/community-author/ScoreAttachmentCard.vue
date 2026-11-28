<script setup lang="ts">
import type { ScoreAttachmentView } from './score-attachment'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { scoreAttachmentReadingsNote } from '../community/score-attachment'

defineProps<{
  record: ScoreAttachmentView
  preview?: boolean
}>()
</script>

<template>
  <view class="score-attachment">
    <view class="score-attachment__title">
      <text>{{ record.nodeLabel }}</text>
      <text v-if="preview" class="score-attachment__source">用户分享</text>
    </view>
    <text v-if="record.completedAt" class="score-attachment__detail">{{ record.completedAt }}</text>
    <SpeedMetrics
      :download="record.metrics.download"
      :upload="record.metrics.upload"
      :latency="record.metrics.latency"
    />
    <view v-if="preview">
      <text class="score-attachment__detail">网络类型 · {{ record.network }}</text>
      <text class="score-attachment__detail score-attachment__note">{{ scoreAttachmentReadingsNote }}</text>
    </view>
  </view>
</template>

<style scoped>
.score-attachment {
  padding: 10px 12px 2px;
  color: var(--ps-color-text);
  background: var(--ps-color-panel);
  border-radius: 14px;
}

.score-attachment__title {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.score-attachment__source {
  flex: none;
  font-size: 12px;
  color: var(--ps-color-accent);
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
</style>
