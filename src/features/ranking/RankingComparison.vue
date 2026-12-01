<script setup lang="ts">
import type { SpeedUnit } from '../speed-units/index.ts'
import type { ComparisonSnapshot } from './anonymous-comparison.ts'
import { computed } from 'wevu'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'
import { formatRankingQueryTime, formatRankingTime } from './presentation.ts'

const props = defineProps<{ state: ComparisonSnapshot, unit: SpeedUnit, confirming: boolean }>()
const emit = defineEmits<{ request: [], dismiss: [], send: [], measure: [] }>()

const completedAt = computed(() => props.state.reading ? formatRankingTime(props.state.reading.completedAtMs) : '')
const readings = computed(() => {
  const { reading } = props.state
  return reading ? `下载 ${formatSpeed(reading.downloadMbps, props.unit)} · 上传 ${formatSpeed(reading.uploadMbps, props.unit)} · 延迟 ${formatLatency(reading.latencyMs)}` : ''
})
const detail = computed(() => {
  const { result } = props.state
  return result ? `同节点同口径 · ${result.sampleCount} 条 · 上次查询 ${formatRankingQueryTime(result.asOfMs)}` : ''
})
const downloadTarget = computed(() => {
  const percentile = props.state.result?.downloadPercentile
  return props.state.status === 'ready' && percentile != null ? [50, 75, 90].find(target => target > percentile) : undefined
})
const message = computed(() => {
  if (props.state.retryAtMs !== null) {
    const previous = props.state.result ? '下方为上次查询结果。' : '本机读数仍可查看。'
    return `查询过于频繁，请稍后重试。${previous}`
  }
  switch (props.state.status) {
    case 'no-record': return '本机近 7 天暂无测速成绩。'
    case 'registration': return '无法确认这条成绩的比较口径，请重新测速。'
    case 'attribution': return '无法核实这条成绩是否已私存，或缺少有效的比较凭证。暂不能比较。'
    case 'transport': return '比较服务暂不可用，本机读数仍可查看。'
    case 'clock': return '无法确认比较时限，请检查设备时间。'
    case 'history': return '无法读取本机测速历史。'
    case 'loading': return '正在查询对比…'
    case 'insufficient': return '公开成绩样本不足，至少 20 条才显示百分比。'
    case 'failed': return props.state.result ? '本次比较失败，下方为上次查询结果。' : '本次比较失败，本机读数仍可查看。'
    default: return ''
  }
})
const requestLabel = computed(() => props.state.status === 'failed' ? '重试对比' : props.state.result ? '重新比较' : '比较公开成绩')
</script>

<template>
  <view class="ranking-comparison">
    <view class="ranking-comparison__line">
      <text class="ranking-comparison__title">我的对比</text>
      <text v-if="completedAt" class="ranking-comparison__muted">本机 · {{ completedAt }}</text>
    </view>
    <text v-if="readings" class="ranking-comparison__reading">{{ readings }}</text>
    <text v-if="message" class="ranking-comparison__muted" role="status">{{ message }}</text>
    <template v-if="state.result">
      <view v-if="state.result.downloadPercentile !== null && state.result.uploadPercentile !== null" class="ranking-comparison__line">
        <text>下载超过 {{ state.result.downloadPercentile }}%</text>
        <text>上传超过 {{ state.result.uploadPercentile }}%</text>
      </view>
      <text class="ranking-comparison__muted">{{ detail }}，仅供参考。</text>
      <text v-if="downloadTarget" class="ranking-comparison__muted">下个目标 · 下载超过 {{ downloadTarget }}% 的可比成绩</text>
    </template>
    <view v-if="confirming" class="ranking-comparison__confirmation">
      <text>发送本次测速摘要？</text>
      <text class="ranking-comparison__muted">将向成绩服务发送节点、测速口径、完成时间、上下行和延迟。若已私存，另发送仅用于从样本排除本轮的凭证。比较不会保存或公开你的成绩。</text>
      <view class="ranking-comparison__line">
        <button class="ranking-comparison__action" @tap="emit('dismiss')">取消</button>
        <button class="ranking-comparison__action ranking-comparison__send" @tap="emit('send')">发送并比较</button>
      </view>
    </view>
    <view v-else class="ranking-comparison__line">
      <button v-if="state.canSend" class="ranking-comparison__action ranking-comparison__request" @tap="emit('request')">{{ requestLabel }}</button>
      <button
        v-else-if="state.status === 'no-record' || state.status === 'registration' || state.status === 'attribution'"
        class="ranking-comparison__action ranking-measure" @tap="emit('measure')"
      >
        去测速
      </button>
    </view>
  </view>
</template>

<style scoped>
.ranking-comparison {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 11px 15px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-comparison__line {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
  justify-content: space-between;
}

.ranking-comparison__title {
  font-size: 17px;
  font-weight: 700;
}

.ranking-comparison__reading {
  font-size: 14px;
}

.ranking-comparison__muted {
  font-size: 12px;
  line-height: 17px;
  color: var(--ps-color-muted);
}

.ranking-comparison__confirmation {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--ps-color-line);
}

.ranking-comparison__action {
  min-height: 44px;
  padding: 6px 12px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.ranking-comparison__action::after {
  border: 0;
}

.ranking-comparison__send {
  color: var(--ps-color-on-primary);
  background: var(--ps-color-accent);
  border-color: var(--ps-color-accent);
}
</style>
