<script setup lang="ts">
import type { SpeedUnit } from '../speed-units/index.ts'
import type { RankingComparisonState } from './index.ts'
import { computed } from 'wevu'
import { formatSpeed } from '../speed-units/index.ts'
import { formatRankingQueryTime, formatRankingTime } from './presentation.ts'

const props = defineProps<{ state: RankingComparisonState, unit: SpeedUnit }>()
const emit = defineEmits<{ retry: [], measure: [] }>()

const record = computed(() => 'record' in props.state ? props.state.record : undefined)
const completedAt = computed(() => record.value ? formatRankingTime(record.value.completedAt) : '')
const detail = computed(() => 'data' in props.state
  ? `同节点同口径 · ${props.state.data.sampleCount} 条 · 对比于 ${formatRankingQueryTime(props.state.data.asOfMs)}`
  : '')
</script>

<template>
  <view class="ps-theme ranking-comparison">
    <view class="ranking-comparison__header">
      <text class="ranking-comparison__title">我的对比</text>
      <text v-if="record" class="ranking-comparison__muted">本机最近一次 · {{ completedAt }}</text>
    </view>
    <view v-if="record" class="ranking-comparison__readings">
      <view class="ranking-comparison__metric">
        <text class="ranking-comparison__muted">下载 {{ formatSpeed(record.downloadMbps, unit) }}</text>
        <view v-if="state.status === 'ready'" class="ranking-comparison__percentile">
          <text>超过</text><text class="ranking-comparison__number">{{ state.data.downloadPercentile }}%</text>
        </view>
      </view>
      <view class="ranking-comparison__metric">
        <text class="ranking-comparison__muted">上传 {{ formatSpeed(record.uploadMbps, unit) }}</text>
        <view v-if="state.status === 'ready'" class="ranking-comparison__percentile">
          <text>超过</text><text class="ranking-comparison__number">{{ state.data.uploadPercentile }}%</text>
        </view>
      </view>
    </view>
    <view v-if="state.status === 'ready' || state.status === 'insufficient'" class="ranking-comparison__summary">
      <text v-if="state.status === 'insufficient'" class="ranking-comparison__message">可比成绩不足 20 条</text>
      <text class="ranking-comparison__muted">{{ detail }}</text>
      <text class="ranking-comparison__muted">近 7 天用户分享成绩，仅供参考。</text>
      <text v-if="state.status === 'ready' && state.downloadTarget" class="ranking-comparison__target">
        下个目标 · 下载超过 {{ state.downloadTarget }}% 的可比成绩
      </text>
    </view>
    <text v-else-if="state.status === 'idle' || state.status === 'loading'" class="ranking-comparison__status ranking-comparison__muted">
      正在查询我的对比…
    </text>
    <view v-else class="ranking-comparison__status">
      <text v-if="state.status === 'failed'" class="ranking-comparison__message">我的对比暂时无法加载</text>
      <text v-else-if="state.status === 'history-failed'" class="ranking-comparison__message">无法读取本机测速历史</text>
      <text v-else class="ranking-comparison__muted ranking-comparison__empty">近 7 天暂无可对比的本机成绩</text>
      <button v-if="state.status === 'empty'" class="ranking-comparison__action" @tap="emit('measure')">去测速</button>
      <button v-else class="ranking-comparison__action" @tap="emit('retry')">重试对比</button>
    </view>
  </view>
</template>

<style scoped>
@import '../../styles/theme.wxss';

.ranking-comparison {
  padding: 11px 15px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-comparison__header {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  align-items: center;
  justify-content: space-between;
}

.ranking-comparison__title {
  font-size: 17px;
  font-weight: 700;
  line-height: 23px;
}

.ranking-comparison__muted {
  font-size: 12px;
  line-height: 17px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.ranking-comparison__readings {
  display: flex;
  padding-top: 6px;
  margin-top: 8px;
  border-top: 1px solid var(--ps-color-line);
}

.ranking-comparison__metric {
  box-sizing: border-box;
  flex: 1 1 0;
  min-width: 0;
}

.ranking-comparison__metric + .ranking-comparison__metric {
  padding-left: 15px;
  border-left: 1px solid var(--ps-color-line);
}

.ranking-comparison__percentile {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  align-items: baseline;
  font-size: 12px;
  font-weight: 700;
}

.ranking-comparison__number {
  font-size: 28px;
  line-height: 32px;
  color: var(--ps-color-accent);
}

.ranking-comparison__summary {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 8px;
}

.ranking-comparison__message {
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}

.ranking-comparison__target {
  margin-top: 8px;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--ps-color-accent);
}

.ranking-comparison__status {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-start;
  margin-top: 10px;
}

.ranking-comparison__empty {
  font-size: 13px;
  line-height: 21px;
}

.ranking-comparison__action {
  box-sizing: border-box;
  width: fit-content;
  min-width: 100px;
  max-width: 100%;
  min-height: 44px;
  padding: 8px 12px;
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.ranking-comparison__action::after {
  border: 0;
}
</style>
