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
    <text class="public-score-attachment__byline">{{ score.byline }}</text>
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

.public-score-attachment__byline,
.public-score-attachment__note {
  display: block;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.public-score-attachment__byline {
  margin-bottom: 2px;
}
</style>
