<script setup lang="ts">
import { computed } from 'wevu'

interface Metric {
  value: string
  ariaLabel: string
}

const props = withDefaults(defineProps<{
  download: Metric
  upload: Metric
  latency: Metric
  separated?: boolean
  showValues?: boolean
  compact?: boolean
}>(), { separated: true, showValues: true })

const metrics = computed(() => [
  { key: 'download', name: '下载', reading: props.download },
  { key: 'upload', name: '上传', reading: props.upload },
  { key: 'latency', name: '延迟', reading: props.latency },
])
</script>

<template>
  <view
    class="speed-metrics"
    :class="{ 'speed-metrics--separated': separated, 'speed-metrics--labels': !showValues, 'speed-metrics--compact': compact }"
  >
    <view
      v-for="metric in metrics"
      :key="metric.key"
      class="speed-metrics__item"
      accessible
      :aria-label="showValues ? metric.reading.ariaLabel : metric.name"
    >
      <view class="speed-metrics__name" aria-hidden="true">
        <view class="speed-metrics__icon" :class="`speed-metrics__icon--${metric.key}`" />
        <text>{{ metric.name }}</text>
      </view>
      <text v-if="showValues" class="speed-metrics__value" aria-hidden="true">{{ metric.reading.value }}</text>
    </view>
  </view>
</template>

<style scoped>
.speed-metrics {
  display: flex;
  padding: 9px 0 11px;
}

.speed-metrics__item {
  position: relative;
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  padding: 0 4px;
  text-align: center;
}

.speed-metrics--separated .speed-metrics__item + .speed-metrics__item::before {
  position: absolute;
  top: 4px;
  bottom: 5px;
  left: 0;
  width: 1px;
  content: '';
  background: var(--ps-color-line);
}

.speed-metrics--separated.speed-metrics--labels .speed-metrics__item + .speed-metrics__item::before {
  top: 1px;
  bottom: 2px;
}

.speed-metrics__name {
  display: flex;
  gap: 5px;
  align-items: center;
  justify-content: center;
  min-height: 24px;
  font-size: 12px;
  line-height: 1.3;
  color: var(--ps-color-muted);
}

.speed-metrics__icon {
  flex: 0 0 15px;
  height: 15px;
  background: var(--ps-color-accent);
  -webkit-mask: var(--speed-metrics-icon) center / contain no-repeat;
  mask: var(--speed-metrics-icon) center / contain no-repeat;
}

.speed-metrics__icon--download {
  --speed-metrics-icon: url('../assets/shared/speed-download.svg');
}

.speed-metrics__icon--upload {
  --speed-metrics-icon: url('../assets/shared/speed-upload.svg');
}

.speed-metrics__icon--latency {
  --speed-metrics-icon: url('../assets/shared/speed-activity.svg');
}

.speed-metrics__value {
  box-sizing: border-box;
  display: block;
  min-height: 29px;
  padding: 4px 0 5px;
  margin-top: 3px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--ps-color-text);
  overflow-wrap: anywhere;
}

.speed-metrics--compact {
  padding: 0 5px 1px;
}

.speed-metrics--compact .speed-metrics__name {
  min-height: 19px;
  line-height: 17px;
}

.speed-metrics--compact .speed-metrics__icon {
  flex-basis: 13px;
  height: 13px;
}

.speed-metrics--compact .speed-metrics__value {
  min-height: 26px;
  padding: 2px 0 3px;
  margin-top: 0;
  line-height: 21px;
}
</style>
