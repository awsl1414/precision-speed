<script setup lang="ts">
import type { SpeedUnit } from '../../speed-units'
import type { SpeedTestPhase } from '../index'
import type { SpeedTestConnectingStage } from './result-feedback'
import { computed } from 'wevu'
import { formatLatency, formatSpeed } from '../../speed-units'

const props = defineProps<{
  phase: SpeedTestPhase
  reading: number | null
  unit: SpeedUnit
  connectingStage?: SpeedTestConnectingStage
}>()

const phaseLabels: Record<SpeedTestPhase, string> = {
  connecting: '正在连接测速服务',
  latency: '正在测延迟',
  download: '正在测下载',
  upload: '正在测上传',
}

const phaseLabel = computed(() => props.phase === 'connecting' && props.connectingStage === 'searching'
  ? '正在查找测速节点'
  : phaseLabels[props.phase])

const readout = computed(() => {
  if (props.phase === 'connecting') {
    return { value: '—', unit: '' }
  }

  const latency = props.phase === 'latency'
  const formatted = latency ? formatLatency(props.reading) : formatSpeed(props.reading, props.unit)
  const unit = latency ? 'ms' : props.unit
  return { value: formatted === '—' ? formatted : formatted.slice(0, -(unit.length + 1)), unit }
})
</script>

<template>
  <view class="speed-gauge">
    <image
      class="speed-gauge__face"
      src="/assets/speed-test/gauge.png"
      mode="widthFix"
      :aria-hidden="true"
    />
    <text class="speed-gauge__value" :class="{ 'speed-gauge__value--compact': readout.value.length > 6 }">
      {{ readout.value }}
    </text>
    <text v-if="readout.unit" class="speed-gauge__unit">{{ readout.unit }}</text>
    <text class="speed-gauge__phase">{{ phaseLabel }}</text>
  </view>
</template>

<style scoped>
.speed-gauge {
  position: relative;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 220px;
  max-width: 100%;
  min-height: 165px;
  padding: 58px 0 8px;
  margin: 0 auto;
  text-align: center;
}

.speed-gauge__face {
  position: absolute;
  top: 0;
  left: 50%;
  width: 191px;
  max-width: 100%;
  height: 165px;
  transform: translateX(-50%);
}

.speed-gauge__value,
.speed-gauge__unit,
.speed-gauge__phase {
  position: relative;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.speed-gauge__value {
  font-size: 44px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.16;
  color: var(--ps-color-text);
}

.speed-gauge__value--compact {
  width: 144px;
  font-size: 30px;
}

.speed-gauge__unit {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.speed-gauge__phase {
  margin-top: 4px;
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--ps-color-accent);
}
</style>
