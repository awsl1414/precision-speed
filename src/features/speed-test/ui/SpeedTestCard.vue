<script setup lang="ts">
import type { SpeedUnit } from '../../speed-units'
import type { V1State } from '../home/v1-round'
import type { ConnectionType, SpeedTestNetworkType } from '../index'
import type { SpeedTestConnectingStage, SpeedTestResultFeedback } from './result-feedback'
import { computed } from 'wevu'
import SpeedMetrics from '../../../components/SpeedMetrics.vue'
import { formatLatency, formatSpeed } from '../../speed-units'
import SpeedTestGauge from './SpeedTestGauge.vue'

const props = defineProps<{
  state: V1State
  unit: SpeedUnit
  connectionType: ConnectionType
  animateStartRing?: boolean
  waitingForCandidates?: boolean
  startDisabled?: boolean
  connectingStage?: SpeedTestConnectingStage
  resultFeedback?: SpeedTestResultFeedback
  publicationNote?: string
  retryPublication?: boolean
}>()

const emit = defineEmits<{
  'start': []
  'cancel': []
  'open-unit-picker': []
  'retest': []
  'open-public-preview': [resultId: string | undefined]
  'retry-comparison': [roundId: string]
}>()

const noNodeHint = '当前无可用测速节点，请稍后重试。'
const stoppedMessages: Record<Extract<V1State, { status: 'stopped' }>['reason'], string> = {
  'measurement-unavailable': '当前没有符合测速条件的节点，请稍后重试。',
  'cancelled': '本次测速已取消',
  'offline': '当前网络不可用，请检查后重试。',
  'network-changed': '检测到网络切换，本轮已结束。',
  'background': '小程序进入后台，本轮测速已结束。',
  'timeout': '连接超时，请检查网络后重试。',
  'aborted': '测速请求已中断，请重试。',
  'network': '测速请求失败，请检查网络后重试。',
  'http': '测速服务响应异常，请稍后重试。',
  'protocol': '未获得有效的测速读数，请重试。',
  'unconfigured': '测速服务暂不可用，请稍后重试。',
  'no-node': noNodeHint,
  'rate-limited': '测速选站请求过于频繁，请稍后重试。',
  'timing': '本次测量计时异常，请重试。',
}

const networkLabels: Record<SpeedTestNetworkType, string> = {
  'wifi': 'Wi-Fi',
  '2g': '2G',
  '3g': '3G',
  '4g': '4G',
  '5g': '5G',
  'unknown': '未知',
}

const activePhase = computed(() => {
  if (props.state.status === 'running') {
    return props.state.phase
  }

  return props.connectingStage ? 'connecting' : undefined
})
const activeConnectingStage = computed(() => props.state.status === 'running' && props.state.phase === 'connecting'
  ? 'searching'
  : props.connectingStage)
const activeReading = computed(() => props.state.status === 'running' ? props.state.reading : null)
const isStopped = computed(() => props.state.status === 'stopped')
const hasNoNodes = computed(() => props.state.status === 'stopped' && props.state.reason === 'no-node')
const result = computed(() => props.state.status === 'succeeded' && !activePhase.value ? props.state.result : undefined)
const feedback = computed(() => result.value && props.state.status === 'succeeded' && props.resultFeedback?.roundId === props.state.roundId
  ? props.resultFeedback
  : undefined)
const comparison = computed(() => feedback.value?.comparison)
const hasAlert = computed(() => props.state.status === 'stopped'
  || (props.state.status === 'idle' && props.connectionType === 'offline'))

const actionHint = computed(() => {
  if (props.waitingForCandidates) {
    return '正在连接测速服务'
  }

  if (props.state.status === 'stopped') {
    return stoppedMessages[props.state.reason]
  }

  switch (props.connectionType) {
    case '2g':
    case '3g':
    case '4g':
    case '5g':
      return '测速会消耗流量，请留意流量套餐'
    case 'offline':
      return '当前网络不可用，请检查网络。测速会消耗流量。'
    default:
      return '测速会消耗流量'
  }
})

function metric(name: string, formatted: string, unit: string) {
  return formatted === '—'
    ? { value: `— ${unit}`, ariaLabel: `${name}：未测得` }
    : { value: formatted, ariaLabel: `${name}：${formatted}` }
}

const showPartial = computed(() => props.state.status === 'stopped' && (props.state.failedPhase !== undefined))
const probeLabel = computed(() => props.state.status !== 'idle' && props.state.probeMs !== undefined
  ? `${props.state.controlKind === 'socket' ? '连接' : 'HTTP'}选点探测 ${formatLatency(props.state.probeMs)}`
  : '')

const metrics = computed(() => {
  const { state } = props
  const values = result.value ?? (state.status === 'running' || state.status === 'stopped' ? state.completed : undefined)
  const status = (phase: 'latency' | 'download' | 'upload', formatted: string) => {
    if (state.status === 'stopped' && state.failedPhase === phase) {
      return state.reason === 'timeout' ? '无响应' : '失败'
    }
    if (state.status !== 'idle' && phase !== 'latency' && state.budgetLimited?.[phase] && formatted !== '—') {
      return `${formatted}（受预算限制）`
    }
    return formatted
  }
  return {
    download: metric('下载', status('download', formatSpeed(values?.downloadMbps, props.unit)), props.unit),
    upload: metric('上传', status('upload', formatSpeed(values?.uploadMbps, props.unit)), props.unit),
    latency: metric('延迟', status('latency', formatLatency(values?.latencyMs)), 'ms'),
  }
})

function formatClock(date: Date): string {
  const hours = date.getHours()
  const minutes = date.getMinutes()
  return `${hours < 10 ? '0' : ''}${hours}:${minutes < 10 ? '0' : ''}${minutes}`
}

const resultMetadata = computed(() => {
  if (!result.value) {
    return ''
  }

  // 不拼节点名称：节点仍随成绩提交并参与比较口径，但不向用户呈现。
  const date = new Date(result.value.completedAt)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${formatClock(date)} · ${networkLabels[result.value.networkType]}`
})

const comparisonDetails = computed(() => {
  const value = comparison.value
  if (value?.status !== 'ready' && value?.status !== 'insufficient') {
    return ''
  }

  // 「对比于」不分本次成功或样本不足：样本不足也是与同一批公开成绩比较（T29 R3 把「查询于」并入）。
  return `近 7 天 · ${value.sampleCount} 条可比公开成绩 · 对比于 ${formatClock(new Date(value.queriedAt))}`
})

function startOrRetest() {
  if (props.state.status === 'idle') {
    emit('start')
  }
  else {
    emit('retest')
  }
}
</script>

<template>
  <view class="ps-theme speed-card">
    <view class="speed-card__panel" :class="{ 'speed-card__panel--ready': !activePhase && !result }">
      <view class="speed-card__header">
        <text v-if="activePhase || result" class="speed-card__heading">本次测速</text>
        <button
          v-if="waitingForCandidates"
          class="speed-card__button speed-card__cancel-wait"
          aria-label="正在连接测速服务，取消测速"
          @tap="emit('cancel')"
        >
          取消测速
        </button>
        <button
          class="speed-card__button speed-card__unit"
          :aria-label="`测速单位 ${unit}，切换单位`"
          @tap="emit('open-unit-picker')"
        >
          <text>{{ unit }}</text>
          <image
            class="speed-card__chevron"
            src="/assets/shell/chevron-down.png"
            mode="aspectFit"
            :aria-hidden="true"
          />
        </button>
      </view>

      <view v-if="activePhase" class="speed-card__running">
        <SpeedTestGauge
          :phase="activePhase"
          :reading="activeReading"
          :unit="unit"
          :connecting-stage="activeConnectingStage"
        />
        <button class="speed-card__button speed-card__cancel" @tap="emit('cancel')">取消测速</button>
        <view class="speed-card__divider" />
      </view>
      <view v-else-if="result" class="speed-card__result">
        <text class="speed-card__title">测速完成</text>
        <text class="speed-card__metadata">{{ resultMetadata }}</text>
      </view>
      <view v-else class="speed-card__ready">
        <button class="speed-card__button speed-card__start" :disabled="startDisabled" @tap="startOrRetest">
          <image
            class="speed-card__start-ring"
            :class="{ 'speed-card__start-ring--animated': animateStartRing }"
            src="/assets/speed-test/start-ring.png"
            mode="aspectFit"
            :aria-hidden="true"
          />
          <view class="speed-card__play" :aria-hidden="true" />
          <text class="speed-card__start-label">{{ isStopped && !hasNoNodes ? '重新测速' : '开始测速' }}</text>
        </button>
        <view class="speed-card__hint">
          <text class="speed-card__hint-line speed-card__hint--info speed-card__hint-line--reserve" aria-hidden="true">{{ noNodeHint }}</text>
          <text
            class="speed-card__hint-line"
            :class="{ 'speed-card__hint--alert': hasAlert && !hasNoNodes && !waitingForCandidates, 'speed-card__hint--info': hasNoNodes && !waitingForCandidates }"
          >
            {{ actionHint }}
          </text>
        </view>
        <view class="speed-card__divider" />
      </view>

      <view class="speed-card__metrics" :class="{ 'speed-card__metrics--result': result }">
        <text v-if="probeLabel" class="speed-card__metadata">
          {{ probeLabel }}
        </text>
        <SpeedMetrics :download="metrics.download" :upload="metrics.upload" :latency="metrics.latency" :show-values="!!activePhase || !!result || showPartial" />
      </view>

      <view v-if="comparison" class="speed-card__comparison">
        <view v-if="comparison.status === 'ready'" class="speed-card__percentiles">
          <text>下载超过 {{ comparison.downloadPercentile }}%</text>
          <text>上传超过 {{ comparison.uploadPercentile }}%</text>
        </view>
        <text v-else-if="comparison.status === 'insufficient'" class="speed-card__comparison-title">公开成绩样本不足</text>
        <text v-else-if="comparison.status === 'loading'" class="speed-card__comparison-title">正在查询排行对比</text>
        <view v-else class="speed-card__comparison-failure">
          <text class="speed-card__comparison-title">排行对比暂不可用</text>
          <button
            v-if="comparison.canRetry && feedback"
            class="speed-card__button speed-card__retry-comparison"
            @tap="emit('retry-comparison', feedback.roundId)"
          >
            重试对比
          </button>
        </view>
        <text v-if="comparisonDetails" class="speed-card__comparison-detail">{{ comparisonDetails }}</text>
        <text
          v-else-if="comparison.status === 'failed' && feedback?.history === 'saved'"
          class="speed-card__comparison-detail speed-card__comparison-detail--failure"
        >
          本次实测结果已保存在历史中。
        </text>
      </view>
    </view>

    <view v-if="result" class="speed-card__result-footer">
      <view class="speed-card__result-actions">
        <button class="speed-card__button speed-card__result-button speed-card__result-button--primary" :disabled="startDisabled" @tap="startOrRetest">
          再测一次
        </button>
        <!-- 公开入口常驻：没有保存回执时仍然可点，由首页先走登录再说明缺口。 -->
        <button
          v-if="feedback?.canOpenPublicPreview"
          class="speed-card__button speed-card__result-button"
          @tap="emit('open-public-preview', feedback.resultId)"
        >
          {{ feedback.publicationAction === 'withdraw' ? '撤回公开' : retryPublication ? '重试公开' : '公开成绩' }}
        </button>
      </view>
      <text class="speed-card__result-note" aria-live="polite">{{ waitingForCandidates ? actionHint : (publicationNote || '结果反映当前设备到测速服务的连接。') }}</text>
      <text v-if="feedback?.history === 'failed'" class="speed-card__history-warning">本次成绩未存入测速历史。</text>
    </view>
  </view>
</template>

<style scoped>
@import '../../../styles/theme.wxss';

.speed-card__panel {
  box-sizing: border-box;
  padding: 11px 15px 0;
  overflow: hidden;
  color: var(--ps-color-text);
  background: var(--ps-color-hero);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.speed-card__panel--ready {
  padding-bottom: 7px;
}

.speed-card__header {
  position: relative;
  z-index: 1;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.speed-card__heading {
  font-size: 15px;
  font-weight: 600;
}

.speed-card__button {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: auto;
  padding: 0 10px;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.speed-card__button::after {
  border: 0;
}

.speed-card__unit {
  flex: none;
  gap: 8px;
  width: 88px;
  min-height: 44px;
  margin-left: auto;
  font-size: 13px;
  font-weight: 400;
  border-color: var(--ps-color-outline);
}

.speed-card__cancel-wait {
  min-height: 44px;
}

.speed-card__chevron {
  width: 14px;
  height: 14px;
}

.speed-card__ready {
  padding-top: 28px;
}

.speed-card__start {
  position: relative;
  flex-direction: column;
  gap: 6px;
  width: 161px;
  max-width: 100%;
  min-height: 161px;
  margin: 0 auto;
  color: var(--ps-color-text);
  background: transparent;
  border: 0;
  border-radius: 50%;
}

.speed-card__start-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

@media (prefers-reduced-motion: no-preference) {
  .speed-card__start-ring--animated {
    animation: speed-card-ring-breathe 2.5s ease-in-out infinite;
  }
}

@keyframes speed-card-ring-breathe {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }

  50% {
    opacity: 0.74;
    transform: scale(0.96);
  }
}

.speed-card__play {
  width: 22px;
  height: 22px;
  background: var(--ps-color-accent);
  -webkit-mask: url('../../../assets/speed-test/play.svg') center / contain no-repeat;
  mask: url('../../../assets/speed-test/play.svg') center / contain no-repeat;
}

.speed-card__start-label {
  font-size: 23px;
  font-weight: 700;
}

.speed-card__hint {
  display: grid;
  min-height: 23px;
  margin-top: 15px;
  font-size: 12px;
  line-height: 23px;
  color: var(--ps-color-muted);
  text-align: center;
}

.speed-card__hint-line {
  grid-area: 1 / 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.speed-card__hint-line--reserve {
  visibility: hidden;
}

.speed-card__hint--alert {
  color: var(--ps-color-alert);
}

.speed-card__hint--info {
  font-size: 13px;
  color: var(--ps-color-accent);
}

.speed-card__divider {
  margin-top: 2px;
  border-top: 1px solid var(--ps-color-line);
}

.speed-card__running {
  margin-top: -6px;
}

.speed-card__cancel {
  width: 136px;
  max-width: 100%;
  min-height: 44px;
  margin: 14px auto 0;
}

.speed-card__running .speed-card__divider {
  margin-top: 12px;
}

.speed-card__title {
  display: block;
  font-size: 29px;
  font-weight: 700;
  line-height: 40px;
}

.speed-card__metadata {
  display: block;
  margin-top: 3px;
  font-size: 13px;
  line-height: 24px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.speed-card__metrics {
  margin: 5px -4px 0;
}

.speed-card__metrics--result {
  margin-top: 13px;
}

.speed-card__comparison {
  padding: 6px 0 20px;
  margin-top: 12px;
  border-top: 1px solid var(--ps-color-line);
}

.speed-card__percentiles {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: center;
}

.speed-card__percentiles text {
  flex: 1 1 125px;
}

.speed-card__percentiles,
.speed-card__comparison-title {
  min-height: 37px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--ps-color-accent);
}

.speed-card__comparison-title {
  display: flex;
  align-items: center;
  color: var(--ps-color-text);
}

.speed-card__comparison-failure {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: center;
  justify-content: space-between;
}

.speed-card__comparison-failure .speed-card__comparison-title {
  flex: 1 1 150px;
}

.speed-card__retry-comparison {
  width: 112px;
  max-width: 100%;
  min-height: 44px;
  margin-left: auto;
}

.speed-card__comparison-detail {
  display: block;
  margin-top: 4px;
  font-size: 13px;
  line-height: 26px;
  color: var(--ps-color-muted);
}

.speed-card__comparison-detail--failure {
  font-size: 12px;
  line-height: 20px;
}

.speed-card__result-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 12px;
}

.speed-card__result-button {
  flex: 1 1 108px;
  min-height: 48px;
}

.speed-card__result-button--primary {
  color: var(--ps-color-on-primary);
  background: var(--ps-color-primary);
  border-color: var(--ps-color-primary);
}

.speed-card__result-note {
  display: block;
  padding: 4px 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
  text-align: left;
}

.speed-card__history-warning {
  display: block;
  padding: 6px 12px;
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
  border-radius: 12px;
}
</style>
