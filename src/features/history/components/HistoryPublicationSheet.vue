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
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const copy = computed(() => {
  switch (props.action) {
    case 'publish':
      return { title: '公开测速成绩', description: '成绩将展示在近期记录，并计入同节点同口径的比较样本。', confirm: '确认公开' }
    case 'withdraw':
      return { title: '撤回公开成绩', description: '撤回后，这条成绩将从近期记录和后续比较样本中移除。本机仍可查看。', confirm: '确认撤回' }
    case 'delete-check':
      return { title: '核对公开状态', description: '删除前需核对排行公开状态。核对成功后会显示适用的删除确认。', confirm: '核对状态' }
    case 'delete-withdraw':
      return { title: '删除并撤回', description: '先撤回排行公开成绩，再从此设备删除这条记录。', confirm: '删除并撤回' }
    default:
      return { title: '删除测速记录', description: '删除后，这条记录将从当前设备的测速历史中移除。', confirm: '删除记录' }
  }
})

const fields = computed(() => {
  const candidate = props.preview
  if (props.action === 'withdraw' && props.withdrawalTime !== undefined) {
    return [{ label: '完成时间', value: formatHistoryTime(props.withdrawalTime) }]
  }
  if (props.action !== 'publish' || !candidate) {
    return []
  }
  const report = candidate.report
  return [
    { label: '成绩来源', value: '用户分享 · 设备读数未经独立验证' },
    { label: '测速节点', value: candidate.nodeLabel },
    { label: '完成时间', value: formatHistoryTime(report.finishedAtMs) },
    { label: '下载', value: formatSpeed(report.downloadBps / 1_000_000, props.unit) },
    { label: '上传', value: formatSpeed(report.uploadBps / 1_000_000, props.unit) },
    { label: '请求延迟', value: formatLatency(report.latencyMs) },
    { label: '网络类型', value: historyNetworkLabels[report.networkType] },
    ...(report.deviceModel ? [{ label: '设备型号', value: report.deviceModel }] : []),
    { label: '公开截止', value: formatHistoryTime(candidate.expiresAtMs) },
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
    close-label="取消"
    :confirm-label="copy.confirm"
    :confirm-disabled="confirmDisabled || (action === 'publish' && !canPublish)"
    :confirm-tone="action === 'publish' || action === 'delete-check' ? 'primary' : 'danger'"
    @close="emit('close')"
    @confirm="emit('confirm')"
  >
    <view v-for="field in fields" :key="field.label" class="history-sheet__field">
      <text>{{ field.label }}</text>
      <text>{{ field.value }}</text>
    </view>
    <text v-if="feedback" class="history-sheet__feedback" aria-live="polite">{{ feedback }}</text>
  </ActionOverlay>
</template>

<style scoped>
.history-sheet__field {
  display: flex;
  gap: 12px;
  justify-content: space-between;
  padding: 8px 0;
  font-size: 14px;
  line-height: 20px;
  border-bottom: 1px solid var(--ps-color-line);
}

.history-sheet__field text:last-child {
  text-align: right;
}

.history-sheet__feedback {
  display: block;
  margin-top: 12px;
  font-size: 14px;
  line-height: 20px;
  color: var(--ps-color-muted);
}
</style>
