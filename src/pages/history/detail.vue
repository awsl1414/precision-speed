<script setup lang="ts">
import type { HistoryDeleteConfirmation, HistoryPublication, SpeedHistoryRecord } from '../../features/history/index'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import HistoryDeleteSheet from '../../features/history/components/HistoryDeleteSheet.vue'
import HistoryStatus from '../../features/history/components/HistoryStatus.vue'
import { formatHistoryMetrics, formatHistoryTime, historyNetworkLabels } from '../../features/history/format'
import { speedHistory, speedUnitPreference } from '../../features/history/runtime'
import { goBack } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const record = ref<SpeedHistoryRecord | null>(null)
const readFailed = ref(false)
const publication = ref<HistoryPublication | null>(null)
const publicationFailed = ref(false)
const confirmation = ref<HistoryDeleteConfirmation | null>(null)
const deleting = ref(false)
const deleted = ref(false)
const deletionError = ref<'local' | 'publication' | 'withdraw' | null>(null)

let id = ''
let revision = 0
let unloaded = false

const details = computed(() => {
  const score = record.value
  if (!score) {
    return null
  }
  return {
    subtitle: `${formatHistoryTime(score.completedAt)} · ${historyNetworkLabels[score.networkType]}`,
    metrics: formatHistoryMetrics(score, unit.value),
  }
})

const publicationLabel = computed(() => {
  switch (publication.value?.status) {
    case 'private': return '未公开'
    case 'withdrawn': return '已撤回'
    case 'published': return '已公开'
    case 'expired': return '已过期'
    default: return publicationFailed.value ? '暂未读取' : '读取中'
  }
})

const publicationNote = computed(() => {
  const status = publication.value
  if (status?.status === 'published') {
    return `公开至 ${formatHistoryTime(status.expiresAt)}`
  }
  if (status?.status === 'expired') {
    return `公开已于 ${formatHistoryTime(status.expiresAt)} 结束`
  }
  return ''
})

const deletionCopy = computed(() => {
  if (deletionError.value === 'withdraw') {
    return { title: '暂未撤回成绩', description: '保留了本机记录。请检查网络后重试。' }
  }
  if (deletionError.value === 'publication') {
    return { title: '暂未读取公开状态', description: '保留了本机记录。请重试查询后再删除。' }
  }
  return { title: '暂未删除记录', description: '保留了本机记录。请重试删除。' }
})

async function refresh() {
  const currentRevision = ++revision
  publication.value = null
  publicationFailed.value = false
  const found = id ? speedHistory.getRecord(id) : { status: 'ready', value: null } as const
  readFailed.value = found.status === 'read-failed'
  record.value = found.status === 'ready' ? found.value : null
  if (!record.value) {
    deletionError.value = null
    confirmation.value = null
    return
  }

  const current = await speedHistory.getPublication(record.value)
  if (currentRevision !== revision) {
    return
  }
  publicationFailed.value = current.status === 'read-failed'
  publication.value = current.status === 'ready' ? current.value : null
}

onLoad((options) => {
  id = options?.id ?? ''
})

onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  if (!deleted.value && !deleting.value) {
    void refresh()
  }
})

onResize(() => {
  layout.value = readWindowLayout()
})

onUnload(() => {
  unloaded = true
  revision++
})

async function back() {
  try {
    await goBack('speed')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}

function requestDelete() {
  if (publication.value) {
    deletionError.value = null
    confirmation.value = publication.value.status === 'published' ? 'withdraw' : 'local'
  }
}

async function retryDelete() {
  await refresh()
  if (publicationFailed.value) {
    deletionError.value = 'publication'
  }
  requestDelete()
}

function cancelDelete() {
  confirmation.value = null
}

async function confirmDelete() {
  const confirmed = confirmation.value
  if (!confirmed || deleting.value) {
    return
  }

  deleting.value = true
  const outcome = await speedHistory.deleteRecord(id, confirmed)
  if (unloaded) {
    return
  }
  deleting.value = false

  if (outcome === 'withdraw-confirmation-required') {
    confirmation.value = 'withdraw'
    await refresh()
    return
  }

  confirmation.value = null
  switch (outcome) {
    case 'deleted':
      deleted.value = true
      await back()
      break
    case 'not-found':
      await refresh()
      break
    case 'withdraw-failed':
      deletionError.value = 'withdraw'
      break
    case 'publication-read-failed':
      deletionError.value = 'publication'
      break
    default:
      deletionError.value = 'local'
  }
}
</script>

<template>
  <view class="ps-theme history-detail">
    <view class="history-detail__body" :aria-hidden="confirmation !== null">
      <AppHeader title="记录详情" :layout="layout" show-back @back="back">
        <template #subtitle>
          <text v-if="details && !deletionError && !deleted" class="history-detail__subtitle">
            {{ details.subtitle }}
          </text>
        </template>
      </AppHeader>

      <scroll-view class="history-detail__scroll" scroll-y enhanced :show-scrollbar="false">
        <view class="history-detail__content" :style="{ paddingBottom: `calc(20px + ${layout.bottomInset}px)` }">
          <view v-if="deleted" class="history-detail__status">
            <HistoryStatus
              kind="empty"
              title="已删除记录"
              description="这条记录已从本机测速历史中移除。"
              action="返回"
              @action="back"
            />
          </view>
          <view v-else-if="deletionError" class="history-detail__status">
            <HistoryStatus
              kind="error"
              :title="deletionCopy.title"
              :description="deletionCopy.description"
              action="重试删除"
              @action="retryDelete"
            />
          </view>
          <view v-else-if="readFailed" class="history-detail__status">
            <HistoryStatus
              kind="error"
              title="暂未读取记录"
              description="请重试读取本机测速记录。"
              action="重试"
              @action="refresh"
            />
          </view>
          <view v-else-if="details">
            <view class="history-detail__metrics">
              <SpeedMetrics
                :download="details.metrics.download"
                :upload="details.metrics.upload"
                :latency="details.metrics.latency"
              />
            </view>
            <view class="history-detail__publication">
              <text class="history-detail__label">排行公开状态</text>
              <text class="history-detail__value" aria-live="polite">{{ publicationLabel }}</text>
            </view>
            <text v-if="publicationNote" class="history-detail__publication-note">{{ publicationNote }}</text>
            <button
              v-if="publicationFailed"
              class="history-detail__action"
              @tap="refresh"
            >
              重试查询
            </button>
            <button
              class="history-detail__action history-detail__action--danger"
              :disabled="!publication"
              @tap="requestDelete"
            >
              删除记录
            </button>
          </view>
          <view v-else class="history-detail__status">
            <HistoryStatus
              kind="empty"
              title="记录已不存在"
              description="返回后可查看其他测速记录。"
              action="返回"
              @action="back"
            />
          </view>
        </view>
      </scroll-view>
    </view>

    <HistoryDeleteSheet
      v-if="confirmation"
      :confirmation="confirmation"
      :bottom-inset="layout.bottomInset"
      :busy="deleting"
      @close="cancelDelete"
      @confirm="confirmDelete"
    />
  </view>
</template>

<json>
{
  "navigationBarTitleText": "记录详情",
  "disableScroll": true
}
</json>

<style scoped>
.history-detail__body {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.history-detail__subtitle {
  display: block;
  padding: 17px 0 0;
}

.history-detail__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.history-detail__content {
  padding: 18px var(--ps-page-gutter) 0;
}

.history-detail__status {
  margin-top: 92px;
}

.history-detail__metrics {
  box-sizing: border-box;
  display: grid;
  align-items: center;
  min-height: 116px;
  padding: 10px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.history-detail__publication {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  min-height: 46px;
  padding: 0 14px;
  margin-top: 18px;
  font-size: 14px;
  line-height: 20px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-detail__label {
  font-weight: 600;
}

.history-detail__value,
.history-detail__publication-note {
  color: var(--ps-color-muted);
}

.history-detail__publication-note {
  display: block;
  font-size: 12px;
  line-height: 18px;
}

.history-detail__action {
  box-sizing: border-box;
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  margin: 18px 0 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-detail__action::after {
  border: 0;
}

.history-detail__action--danger {
  color: var(--ps-color-alert);
}

.history-detail__action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
