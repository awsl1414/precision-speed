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
  <view class="ps-theme ranking-comparison" :class="{ 'ranking-comparison--empty': state.status === 'empty' }">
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
    <view v-if="state.status === 'ready'" class="ranking-comparison__summary">
      <text class="ranking-comparison__muted">{{ detail }}</text>
      <text class="ranking-comparison__muted">近 7 天用户分享成绩，仅供参考。</text>
      <text v-if="state.downloadTarget" class="ranking-comparison__target">
        下个目标 · 下载超过 {{ state.downloadTarget }}% 的可比成绩
      </text>
    </view>
    <view v-else-if="state.status === 'insufficient'" class="ranking-comparison__summary">
      <text class="ranking-comparison__message">公开成绩样本不足</text>
      <text class="ranking-comparison__muted">至少 20 条可比成绩后显示百分比</text>
      <text class="ranking-comparison__muted">{{ detail }}</text>
    </view>
    <view v-else-if="state.status === 'failed'" class="ranking-comparison__summary">
      <text class="ranking-comparison__message">对比暂不可用</text>
      <view class="ranking-comparison__recovery">
        <text class="ranking-comparison__muted">本次实测值仍可查看</text>
        <button class="ranking-comparison__action ranking-comparison__action--retry" @tap="emit('retry')">重试对比</button>
      </view>
    </view>
    <text v-else-if="state.status === 'idle' || state.status === 'loading'" class="ranking-comparison__status ranking-comparison__muted">
      正在查询我的对比…
    </text>
    <view v-else-if="state.status === 'empty'" class="ranking-comparison__empty">
      <view class="ranking-comparison__prompt">
        <text>测一次，看看你的网速</text>
        <text>超过多少公开成绩</text>
      </view>
      <button class="ranking-comparison__action ranking-comparison__action--primary" @tap="emit('measure')">去测速</button>
    </view>
    <view v-else class="ranking-comparison__status">
      <text class="ranking-comparison__prompt">无法读取本机测速历史</text>
      <button class="ranking-comparison__action" @tap="emit('retry')">重试对比</button>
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

.ranking-comparison--empty {
  padding-bottom: 24px;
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
  line-height: 25px;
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
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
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

.ranking-comparison__empty,
.ranking-comparison__recovery {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
  justify-content: space-between;
}

.ranking-comparison__empty {
  margin-top: 3px;
}

.ranking-comparison__prompt {
  font-size: 13px;
  line-height: 19px;
  color: var(--ps-color-muted);
}

.ranking-comparison__empty .ranking-comparison__prompt {
  display: flex;
  flex: 1 1 154px;
  flex-direction: column;
  min-width: 0;
  line-height: 16px;
}

.ranking-comparison__action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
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
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.ranking-comparison__action::after {
  border: 0;
}

.ranking-comparison__action--primary {
  flex: none;
  min-width: 90px;
  margin-left: auto;
  font-size: 14px;
  font-weight: 700;
  color: var(--ps-color-on-primary);
  background: var(--ps-color-accent);
  border-color: var(--ps-color-accent);
}

.ranking-comparison__action--retry {
  min-width: 84px;
  margin-left: auto;
}
</style>
