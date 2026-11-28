<script setup lang="ts">
import type { RankingPublicationPreview } from '../../ranking/publication'
import type { SpeedUnit } from '../../speed-units/index'
import { computed } from 'wevu'
import ActionOverlay from '../../../components/ActionOverlay.vue'
import { formatLatency, formatSpeed } from '../../speed-units/index'
import { formatHistoryTime, historyNetworkLabels } from '../format'

const props = defineProps<{
  action: 'publish' | 'withdraw' | 'delete-check' | 'delete-withdraw' | 'delete-local'
  preview: RankingPublicationPreview | null
  unit: SpeedUnit
  busy: boolean
  covered: boolean
  bottomInset: number
  feedback: string
  canPublish: boolean
  confirmDisabled?: boolean
  withdrawalTime?: number
  withdrawalState?: 'pending' | 'stale' | 'unknown'
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const copy = computed(() => {
  switch (props.action) {
    case 'publish':
      return {
        title: '公开本次成绩',
        description: props.preview
          ? `以下字段将公开至 ${formatHistoryTime(props.preview.expiresAtMs)}。成绩将计入同节点同口径的比较样本。`
          : '成绩将展示在近期记录，并计入同节点同口径的比较样本。',
        confirm: props.busy ? '公开中…' : '确认公开',
      }
    case 'withdraw':
      switch (props.withdrawalState) {
        case 'pending':
          return { title: '正在撤回公开', description: '这条成绩的撤回请求正在处理。', confirm: '撤回中…' }
        case 'stale':
          return { title: '公开记录已更新', description: '请刷新确认最新记录，再决定是否撤回。', confirm: '刷新记录' }
        case 'unknown':
          return { title: '撤回结果待确认', description: '列表暂时保留这条记录。再次确认会重试同一次撤回。', confirm: '重试撤回' }
      }
      return { title: '撤回公开成绩', description: '撤回后，这条成绩将从近期记录和后续比较样本中移除。本机仍可查看。', confirm: '确认撤回' }
    case 'delete-check':
      return { title: '先核对公开状态', description: '核对后再确认仅删除本机记录，或同时撤回公开成绩。', confirm: '核对状态' }
    case 'delete-withdraw':
      return { title: '删除并撤回', description: '先撤回排行公开成绩，再从此设备删除这条记录。', confirm: '删除并撤回' }
    default:
      return { title: '删除测速记录', description: '删除后，这条记录将从当前设备的测速历史中移除。', confirm: '删除记录' }
  }
})

const measurements = computed(() => {
  if (!props.preview) {
    return []
  }
  const { report } = props.preview
  return [
    { label: '下载速率', value: formatSpeed(report.downloadBps / 1_000_000, props.unit) },
    { label: '上传速率', value: formatSpeed(report.uploadBps / 1_000_000, props.unit) },
    { label: '请求延迟', value: formatLatency(report.latencyMs) },
  ]
})

const fields = computed(() => {
  if (!props.preview) {
    return []
  }
  const { nodeLabel, report } = props.preview
  return [
    { label: '测速时间', value: formatHistoryTime(report.finishedAtMs) },
    { label: '网络类型', value: historyNetworkLabels[report.networkType] },
    ...(report.deviceModel ? [{ label: '设备型号', value: report.deviceModel }] : []),
    { label: '测速节点', value: nodeLabel },
    { label: '成绩来源', value: '用户分享 · 设备读数未经独立验证' },
  ]
})
</script>

<template>
  <ActionOverlay
    open
    kind="sheet"
    :title="copy.title"
    :description="copy.description"
    :busy="busy"
    :covered="covered"
    :bottom-inset="bottomInset"
    :close-label="action === 'publish' ? undefined : withdrawalState === 'unknown' ? '关闭' : '取消'"
    :confirm-label="copy.confirm"
    :confirm-disabled="confirmDisabled || (action === 'publish' && !canPublish)"
    :confirm-tone="action === 'publish' ? 'primary' : action === 'delete-check' || withdrawalState ? 'outline' : 'danger'"
    @close="emit('close')"
    @confirm="emit('confirm')"
  >
    <view v-if="action === 'publish' && preview" class="history-sheet__preview">
      <view class="history-sheet__metrics">
        <view v-for="metric in measurements" :key="metric.label" class="history-sheet__metric">
          <text class="history-sheet__metric-label">{{ metric.label }}</text>
          <text class="history-sheet__metric-value">{{ metric.value }}</text>
        </view>
      </view>
      <view v-for="field in fields" :key="field.label" class="history-sheet__field">
        <text>{{ field.label }}</text>
        <text>{{ field.value }}</text>
      </view>
    </view>
    <view v-else-if="action === 'withdraw' && !withdrawalState && withdrawalTime !== undefined" class="history-sheet__withdrawal">
      <text>完成时间</text>
      <text>{{ formatHistoryTime(withdrawalTime) }}</text>
    </view>
    <text v-if="feedback && !withdrawalState" class="history-sheet__feedback" aria-live="polite">{{ feedback }}</text>
  </ActionOverlay>
</template>

<style scoped>
.history-sheet__preview {
  padding: 8px 14px 5px;
  margin-top: 14px;
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.history-sheet__metrics {
  display: flex;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--ps-color-line);
}

.history-sheet__metric {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  gap: 2px;
  align-items: center;
  min-width: 0;
  text-align: center;
}

.history-sheet__metric-label {
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.history-sheet__metric-value {
  max-width: 100%;
  font-size: 15px;
  font-weight: 600;
  line-height: 21px;
  overflow-wrap: anywhere;
}

.history-sheet__field,
.history-sheet__withdrawal {
  display: flex;
  gap: 4px 12px;
  justify-content: space-between;
  padding: 4px 0;
  font-size: 13px;
  line-height: 20px;
}

.history-sheet__withdrawal {
  padding: 8px 0;
  font-size: 14px;
  border-bottom: 1px solid var(--ps-color-line);
}

.history-sheet__field text:first-child {
  flex: none;
  color: var(--ps-color-muted);
}

.history-sheet__field text:last-child,
.history-sheet__withdrawal text:last-child {
  min-width: 0;
  text-align: right;
  overflow-wrap: anywhere;
}

.history-sheet__feedback {
  display: block;
  margin-top: 12px;
  font-size: 14px;
  line-height: 20px;
  color: var(--ps-color-muted);
}
</style>
