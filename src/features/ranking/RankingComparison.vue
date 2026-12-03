<script setup lang="ts">
import type { SpeedUnit } from '../speed-units/index.ts'
import type { ComparisonSnapshot } from './anonymous-comparison.ts'
import { computed } from 'wevu'
import { formatSpeed } from '../speed-units/index.ts'
import { formatRankingQueryTime, formatRankingTime } from './presentation.ts'
import { comparisonCopy } from './state-copy.ts'

const props = defineProps<{
  state: ComparisonSnapshot
  unit: SpeedUnit
  confirming: boolean
  /** 首屏还在取第一批公开记录：Figma 把这句加载提示放在「我的对比」卡片里。 */
  loading: boolean
  /** 公开榜单已确认为空：用于区分「本机没有成绩」和「本机和公开都没有成绩」两种空态。 */
  noPublic: boolean
}>()
const emit = defineEmits<{ request: [], dismiss: [], send: [], measure: [], retry: [] }>()

const copy = computed(() => comparisonCopy(props.state, { loading: props.loading, noPublic: props.noPublic }))
const completedAt = computed(() => props.state.reading ? formatRankingTime(props.state.reading.completedAtMs) : '')
const readings = computed(() => {
  const { reading } = props.state
  return reading
    ? {
        download: `下载 ${formatSpeed(reading.downloadMbps, props.unit)}`,
        upload: `上传 ${formatSpeed(reading.uploadMbps, props.unit)}`,
      }
    : null
})
const percentiles = computed(() => {
  const { result } = props.state
  if (!result || result.downloadPercentile === null || result.uploadPercentile === null) {
    return null
  }
  // 百分位自带「下载/上传」前缀：屏读不再依赖视觉列位置，并与测速结果页（SpeedTestCard）同构。
  return [
    { key: 'download', text: `下载超过 ${result.downloadPercentile}%` },
    { key: 'upload', text: `上传超过 ${result.uploadPercentile}%` },
  ]
})
// 样本行与 SpeedTestCard 的对比说明共用一套措辞（T29 R3 V2）：周期 + 口径 + 对比于。
const detail = computed(() => {
  const { result } = props.state
  return result ? `近 7 天 · ${result.sampleCount} 条可比公开成绩 · 对比于 ${formatRankingQueryTime(result.asOfMs)}` : ''
})
const downloadTarget = computed(() => {
  const percentile = props.state.result?.downloadPercentile
  return props.state.status === 'ready' && percentile != null ? [50, 75, 90].find(target => target > percentile) : undefined
})
// 只有「去测速」可以和说明同行靠右；其余动作（重试对比、比较公开成绩）仍按原位置单独成行。
const measureOnly = computed(() => copy.value.action === 'measure')
</script>

<template>
  <view class="ranking-comparison">
    <view class="ranking-comparison__line">
      <text class="ranking-comparison__title">我的对比</text>
      <text v-if="completedAt" class="ranking-comparison__muted">本机最近一次 · {{ completedAt }}</text>
    </view>

    <view v-if="readings" class="ranking-comparison__readings">
      <text class="ranking-comparison__reading">{{ readings.download }}</text>
      <text class="ranking-comparison__reading">{{ readings.upload }}</text>
    </view>

    <text v-if="copy.headline" class="ranking-comparison__headline">{{ copy.headline }}</text>

    <!-- 说明与动作同行、按钮靠右（Figma 11 区 44:251 / 44:419，与页头「刷新」同侧）。
         无任何成绩时的两行邀请另起一行展示，按钮仍在该行右侧。 -->
    <view v-if="copy.prompt.length || copy.message || measureOnly" class="ranking-comparison__line ranking-comparison__line--inline">
      <view v-if="copy.prompt.length" class="ranking-comparison__prompt">
        <text v-for="line in copy.prompt" :key="line">{{ line }}</text>
      </view>
      <text v-else-if="copy.message" class="ranking-comparison__muted" role="status">{{ copy.message }}</text>
      <button v-if="measureOnly" class="ranking-comparison__action ranking-measure" @tap="emit('measure')">去测速</button>
    </view>

    <view v-if="percentiles" class="ranking-comparison__readings ranking-comparison__readings--percentile">
      <text
        v-for="item in percentiles" :key="item.key" class="ranking-comparison__percentile"
        :aria-label="`${item.text} 的公开成绩`"
      >
        {{ item.text }}
      </text>
    </view>
    <text v-if="detail" class="ranking-comparison__muted">{{ detail }}</text>
    <text v-if="downloadTarget" class="ranking-comparison__muted ranking-comparison__goal">下个目标 · 下载超过 {{ downloadTarget }}% 的公开成绩</text>

    <view v-if="confirming" class="ranking-comparison__confirmation">
      <text>发送本次测速摘要？</text>
      <text class="ranking-comparison__muted">将向成绩服务发送节点、测速口径、完成时间、上下行和延迟。若已私存，另发送仅用于从样本排除本轮的凭证。比较不会保存或公开你的成绩。</text>
      <view class="ranking-comparison__line">
        <button class="ranking-comparison__action" @tap="emit('dismiss')">取消</button>
        <button class="ranking-comparison__action ranking-comparison__send" @tap="emit('send')">发送并比较</button>
      </view>
    </view>
    <view v-else-if="copy.action !== 'none' && !copy.prompt.length && !measureOnly" class="ranking-comparison__line ranking-comparison__line--inline ranking-comparison__line--end">
      <button
        v-if="copy.action === 'retry'" class="ranking-comparison__action ranking-comparison__retry" @tap="emit('retry')"
      >
        重试对比
      </button>
      <button v-else class="ranking-comparison__action ranking-comparison__request" @tap="emit('request')">{{ copy.requestLabel }}</button>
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

/* 说明与动作同行：说明占满剩余宽度，按钮才能贴右（Figma 11 区 44:251 / 44:419）。
   不给说明 `flex: 1` 时它会按内容撑满整行，把按钮挤到下一行左侧。 */
.ranking-comparison__line--inline {
  flex-wrap: nowrap;
  justify-content: space-between;
}

.ranking-comparison__line--inline > .ranking-comparison__muted {
  flex: 1 1 auto;
  min-width: 0;
}

/* 没有说明文字、只有动作时，靠右与页头「刷新」同侧。 */
.ranking-comparison__line--end {
  justify-content: flex-end;
}

.ranking-comparison__title {
  font-size: 17px;
  font-weight: 700;
}

.ranking-comparison__readings {
  display: flex;
  padding: 6px 0;
  border-top: 1px solid var(--ps-color-line);
  border-bottom: 1px solid var(--ps-color-line);
}

.ranking-comparison__readings--percentile {
  padding: 0;
  border-bottom: 0;
}

.ranking-comparison__reading {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  line-height: 22px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.ranking-comparison__reading + .ranking-comparison__reading {
  padding-left: 12px;
  border-left: 1px solid var(--ps-color-line);
}

.ranking-comparison__percentile {
  flex: 1;
  min-width: 0;
  font-size: 20px;
  font-weight: 700;
  line-height: 26px;
  color: var(--ps-color-accent);
}

.ranking-comparison__percentile + .ranking-comparison__percentile {
  padding-left: 12px;
  border-left: 1px solid var(--ps-color-line);
}

.ranking-comparison__headline {
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.ranking-comparison__muted {
  font-size: 12px;
  line-height: 17px;
  color: var(--ps-color-muted);
}

.ranking-comparison__goal {
  font-weight: 500;
}

.ranking-comparison__prompt {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  font-size: 13px;
  line-height: 22px;
  color: var(--ps-color-muted);
}

.ranking-comparison__confirmation {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--ps-color-line);
}

/* 小程序原生 button 的文本默认左上对齐：不显式居中时，按钮看上去像「文字浮在框外」，
   与 Figma 的居中文案不一致。所有对比动作按钮都按同一规格居中。 */
.ranking-comparison__action {
  flex: none;
  width: 96px;
  min-height: 44px;
  padding: 6px 10px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  text-align: center;
  white-space: nowrap;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

/* 无成绩时的「去测速」在 Figma 里是 90px 宽、14px 字（12:6208 / 12:15210）。 */
.ranking-comparison__action.ranking-measure {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 90px;
  padding: 0 12px;
  font-size: 14px;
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
