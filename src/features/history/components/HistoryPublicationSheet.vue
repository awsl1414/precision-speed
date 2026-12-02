<script setup lang="ts">
import type { SpeedUnit } from '../../speed-units/index'
import { computed } from 'wevu'
import ActionOverlay from '../../../components/ActionOverlay.vue'
import { formatLatency, formatSpeed } from '../../speed-units/index'
import { formatHistoryTime } from '../format'

export interface HistorySheetPreview {
  readonly nodeLabel: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
  readonly publicationExpiresAtMs: number
  readonly retainedUntilMs: number
}

const props = defineProps<{
  action: 'publish' | 'withdraw' | 'delete-remote' | 'delete-local' | 'claim' | 'receipt' | 'check-delete'
  preview: HistorySheetPreview | null
  unit: SpeedUnit
  busy: boolean
  covered: boolean
  bottomInset: number
  feedback: string
  confirmDisabled?: boolean
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const copy = computed(() => {
  switch (props.action) {
    case 'publish':
      return {
        title: '确认公开这条成绩',
        // 用 §04 说明页的「可比公开成绩」，不再用实现侧自造的「同节点同口径」（T29 R3）。
        description: '公开后，这条成绩出现在近期记录，并计入可比公开成绩的比较样本。',
        confirm: props.busy ? '公开中…' : '确认公开',
      }
    case 'withdraw':
      return {
        title: '撤回公开成绩',
        // 与排行页行内撤回（state-copy.ts 的 withdrawalCopy.confirm）同句，避免同一动作两套正文。
        description: '这条成绩将从近期记录和后续对比样本中移除。本机历史仍可查看。',
        confirm: props.busy ? '撤回中…' : '确认撤回',
      }
    case 'delete-remote':
      return {
        title: '删除远端成绩',
        description: '同时退出私存读取、排行榜和对比。只影响远端，不回写其他设备、本机历史或已发布的社区帖子。',
        confirm: props.busy ? '删除中…' : '删除远端成绩',
      }
    case 'claim':
      return {
        title: '认领到当前账号',
        description: '认领后这条游客成绩归当前账号所有，原游客凭证不再能读取或删除它。不重传、不自动上榜。',
        confirm: props.busy ? '认领中…' : '确认认领',
      }
    case 'check-delete':
      return {
        title: '先核对公开状态',
        description: '核对后再确认仅删除本机记录，或同时撤回公开成绩。',
        confirm: props.busy ? '核对中…' : '核对状态',
      }
    case 'receipt':
      return {
        title: '核对上次操作',
        description: '只按原动作与原键查询回执。返回未决或查不到时不代表没有提交。',
        confirm: props.busy ? '查询中…' : '查询回执',
      }
    default:
      return {
        title: '删除本机记录',
        description: '只从这台设备的测速历史移除。不会撤回远端上榜成绩，也不会发出远端请求。',
        confirm: props.busy ? '删除中…' : '删除记录',
      }
  }
})

const measurements = computed(() => {
  const preview = props.preview
  if (!preview) {
    return []
  }
  return [
    { label: '下载速率', value: formatSpeed(preview.downloadBps / 1_000_000, props.unit) },
    { label: '上传速率', value: formatSpeed(preview.uploadBps / 1_000_000, props.unit) },
    { label: '请求延迟', value: formatLatency(preview.latencyMs) },
  ]
})

const fields = computed(() => {
  const preview = props.preview
  if (!preview) {
    return []
  }
  const rows = [
    { label: '测速时间', value: formatHistoryTime(preview.completedAtMs) },
    { label: '测速节点', value: preview.nodeLabel },
  ]
  if (props.action === 'publish' || props.action === 'claim') {
    rows.push({ label: '成绩来源', value: '用户分享 · 设备读数未经独立验证' })
  }
  if (props.action === 'publish') {
    rows.push({ label: '公开截止', value: formatHistoryTime(preview.publicationExpiresAtMs) })
  }
  if (props.action === 'withdraw') {
    rows.push({ label: '公开截止', value: formatHistoryTime(preview.publicationExpiresAtMs) })
  }
  if (props.action === 'delete-remote' || props.action === 'claim') {
    rows.push({ label: '远端留存至', value: formatHistoryTime(preview.retainedUntilMs) })
  }
  if (props.action === 'delete-local') {
    rows.push({ label: '范围', value: '仅这台设备的本机历史' })
  }
  return rows
})

const showMetrics = computed(() => props.preview !== null && props.action !== 'withdraw'
  && props.action !== 'delete-remote' && props.action !== 'delete-local' && props.action !== 'receipt'
  && props.action !== 'check-delete')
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
    :close-label="action === 'publish' ? undefined : '取消'"
    :confirm-label="copy.confirm"
    :confirm-disabled="confirmDisabled"
    :confirm-tone="action === 'publish' || action === 'claim' ? 'primary' : action === 'receipt' || action === 'check-delete' ? 'outline' : 'danger'"
    @close="emit('close')"
    @confirm="emit('confirm')"
  >
    <view v-if="preview || action === 'delete-local'" class="history-sheet__preview">
      <view v-if="showMetrics" class="history-sheet__metrics">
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
    <text v-if="feedback" class="history-sheet__feedback" aria-live="polite">{{ feedback }}</text>
  </ActionOverlay>
</template>

<style scoped>
.history-sheet__preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.history-sheet__metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  padding: 10px 0 12px;
  border-bottom: 1px solid var(--ps-color-line);
}

.history-sheet__metric {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.history-sheet__metric-label {
  font-size: 12px;
  color: var(--ps-color-muted);
}

.history-sheet__metric-value {
  font-size: 15px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.history-sheet__field {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.history-sheet__feedback {
  display: block;
  padding-top: 10px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-alert);
  overflow-wrap: anywhere;
}
</style>
