<script setup lang="ts">
import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import { computed, onDetached, ref } from 'wevu'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { speedUnitPreference } from '../history/runtime'
import { presentPublicScoreAttachment, scoreAttachmentReadingsNote } from './score-attachment'

const props = defineProps<{ attachment: AuthorScoreAttachment }>()

const unit = ref(speedUnitPreference.getUnit())
const stopUnit = speedUnitPreference.subscribe(() => unit.value = speedUnitPreference.getUnit())
onDetached(stopUnit)

const score = computed(() => presentPublicScoreAttachment(props.attachment, unit.value))
</script>

<template>
  <view class="public-score-attachment">
    <view class="public-score-attachment__heading">
      <text>附带测速 · {{ score.network }}</text>
      <text class="public-score-attachment__source">{{ score.source }}</text>
    </view>
    <text class="public-score-attachment__node">{{ score.nodeLabel }}</text>
    <SpeedMetrics
      :download="score.metrics.download"
      :upload="score.metrics.upload"
      :latency="score.metrics.latency"
    />
    <text class="public-score-attachment__note">{{ scoreAttachmentReadingsNote }}</text>
  </view>
</template>

<style scoped>
.public-score-attachment {
  padding: 9px 11px 11px;
  margin: 12px 0;
  background: var(--ps-color-panel);
  border: 1px solid var(--ps-color-line);
  border-radius: 15px;
}

.public-score-attachment__heading,
.public-score-attachment__note {
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.public-score-attachment__heading {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
}

.public-score-attachment__source {
  flex: none;
  color: var(--ps-color-accent);
}

.public-score-attachment__node,
.public-score-attachment__note {
  display: block;
}

.public-score-attachment__node {
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  color: var(--ps-color-text);
  overflow-wrap: anywhere;
}
</style>
