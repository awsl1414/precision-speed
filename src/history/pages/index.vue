<script setup lang="ts">
import type { SpeedHistoryRecord } from '../../features/history/index'
import type { HistoryOwnResultView } from '../../features/history/publication'
import { computed, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import HistoryStatus from '../../features/history/components/HistoryStatus.vue'
import { formatHistoryMetrics, formatHistoryTime, formatOwnResultMetrics, historyNetworkLabels, publicationStateLabels } from '../../features/history/format'
import { hubHistoryResults, speedHistory, speedUnitPreference } from '../../features/history/runtime'
import { goBack, openPage, selectTab } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const records = ref<readonly SpeedHistoryRecord[]>([])
const readFailed = ref(false)

const remoteAvailable = ref(hubHistoryResults.available())
const remoteStatus = ref<'unavailable' | 'loading' | 'ready' | 'failed'>('unavailable')
const remoteItems = ref<readonly HistoryOwnResultView[]>([])
const remoteNextCursor = ref<string | null>(null)
const remoteUpdatedAt = ref(0)
const remoteRefreshFailed = ref(false)
const remoteLoadingMore = ref(false)
const remoteFeedback = ref('')

const rows = computed(() => records.value.map(record => ({
  id: record.id,
  completedAt: formatHistoryTime(record.completedAt),
  network: historyNetworkLabels[record.networkType],
  metrics: formatHistoryMetrics(record, unit.value),
})))

const remoteRows = computed(() => remoteItems.value.map(item => ({
  resultId: item.resultId,
  completedAt: formatHistoryTime(item.completedAtMs),
  publication: publicationStateLabels[item.publication.state],
  metrics: formatOwnResultMetrics(item.summary, unit.value),
})))

const remoteLabel = computed(() => {
  switch (remoteStatus.value) {
    case 'unavailable': return '远端暂不可用'
    case 'loading': return '读取中'
    case 'failed': return '暂未读取'
    default: return remoteUpdatedAt.value ? `更新于 ${formatHistoryTime(remoteUpdatedAt.value)}` : ''
  }
})

const {
  enabled: adEnabled,
  adUnitIds,
  scrollEvent,
  scrollSelector,
  viewport,
  layoutRevision,
  speedTestActive,
  operationActive,
  runOperation,
  restoreScroll,
} = useInlineAdPlacement('history', '.history__scroll', () => rows.value)

const { count: adAfter } = getAdvertisingPlacement('history')
const rowGroups = computed(() => adEnabled ? [rows.value.slice(0, adAfter), rows.value.slice(adAfter)] : [rows.value])

let remoteRevision = 0

function refresh() {
  const result = speedHistory.list()
  readFailed.value = result.status === 'read-failed'
  records.value = result.status === 'ready' ? result.value : []
}

function resetRemote() {
  remoteRevision++
  remoteItems.value = []
  remoteNextCursor.value = null
  remoteUpdatedAt.value = 0
  remoteRefreshFailed.value = false
  remoteLoadingMore.value = false
  remoteFeedback.value = ''
  remoteStatus.value = 'unavailable'
}

function toView(asOfMs: number, record: { resultId: string, resultRevision: string, summary: HistoryOwnResultView['summary'], retainedUntilMs: number, publication: HistoryOwnResultView['publication'] }): HistoryOwnResultView {
  return {
    resultId: record.resultId,
    resultRevision: record.resultRevision,
    summary: record.summary,
    completedAtMs: record.summary.completedAtMs,
    retainedUntilMs: record.retainedUntilMs,
    publication: record.publication,
    expiresAtMs: record.summary.completedAtMs + 168 * 60 * 60 * 1000,
    claimable: hubHistoryResults.scope()?.claim === true,
    asOfMs,
  }
}

function refreshRemote() {
  const current = ++remoteRevision
  const available = hubHistoryResults.available()
  remoteAvailable.value = available
  if (!available) {
    resetRemote()
    return
  }
  if (remoteItems.value.length === 0) {
    remoteStatus.value = 'loading'
  }
  remoteFeedback.value = ''
  const task = hubHistoryResults.list()
  void task.result.then((result) => {
    if (current !== remoteRevision) {
      return
    }
    if (!result.ok) {
      if (remoteItems.value.length > 0) {
        remoteRefreshFailed.value = true
        remoteStatus.value = 'ready'
        remoteFeedback.value = '暂时未能刷新远端成绩，保留上次结果。'
      }
      else {
        remoteStatus.value = 'failed'
      }
      return
    }
    remoteRefreshFailed.value = false
    remoteItems.value = result.value.items.map(record => toView(result.value.asOfMs, record))
    remoteNextCursor.value = result.value.nextCursor
    remoteUpdatedAt.value = result.value.asOfMs
    remoteStatus.value = 'ready'
  })
}

function loadMoreRemote() {
  const cursor = remoteNextCursor.value
  if (!cursor || remoteLoadingMore.value) {
    return
  }
  const current = remoteRevision
  remoteLoadingMore.value = true
  remoteFeedback.value = ''
  const task = hubHistoryResults.list({ cursor })
  void task.result.then((result) => {
    if (current !== remoteRevision) {
      return
    }
    remoteLoadingMore.value = false
    if (!result.ok) {
      remoteFeedback.value = '暂时未能加载更早的远端成绩，可重试。'
      return
    }
    const seen = new Set(remoteItems.value.map(item => item.resultId))
    const added = result.value.items
      .filter(record => !seen.has(record.resultId))
      .map(record => toView(result.value.asOfMs, record))
    remoteItems.value = [...remoteItems.value, ...added]
    remoteNextCursor.value = result.value.nextCursor
    remoteUpdatedAt.value = result.value.asOfMs
  })
}

const unsubscribeRemote = hubHistoryResults.onChange(() => {
  resetRemote()
  refreshRemote()
})

onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  refresh()
  refreshRemote()
})

onResize(() => {
  layout.value = readWindowLayout()
})

onUnload(() => {
  remoteRevision++
  unsubscribeRemote()
})

async function openRecord(id: string) {
  try {
    await runOperation(() => openPage({ path: 'history/pages/detail', query: { id } }))
  }
  catch {
    wx.showToast({ title: '暂无法打开记录，请重试', icon: 'none' })
  }
}

async function openRemoteRecord(resultId: string) {
  try {
    await runOperation(() => openPage({ path: 'history/pages/detail', query: { resultId } }))
  }
  catch {
    wx.showToast({ title: '暂无法打开成绩，请重试', icon: 'none' })
  }
}

async function startSpeedTest() {
  try {
    await runOperation(() => selectTab('speed'))
  }
  catch {
    wx.showToast({ title: '暂无法前往测速，请重试', icon: 'none' })
  }
}

async function back() {
  try {
    await runOperation(() => goBack('speed'))
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme history">
    <AppHeader title="测速历史" :layout="layout" show-back @back="back">
      <template #subtitle>
        <text class="history__subtitle">本机最近的成功测速</text>
      </template>
    </AppHeader>

    <scroll-view class="history__scroll" scroll-y enhanced :show-scrollbar="false" :bindscroll="scrollEvent">
      <view class="history__content" :style="{ paddingBottom: `calc(20px + ${layout.bottomInset}px)` }">
        <view v-if="readFailed" class="history__status--error">
          <HistoryStatus
            kind="error"
            title="暂未读取本机测速历史"
            description="请重试读取本机记录。"
            action="重试"
            @action="refresh"
          />
        </view>
        <view v-else-if="rows.length === 0" class="history__status">
          <HistoryStatus
            kind="empty"
            title="暂无测速记录"
            description="完成一次测速，就可以在这里回看。"
            action="去测速"
            @action="startSpeedTest"
          />
        </view>
        <view v-show="rows.length > 0">
          <template v-for="(groupRows, group) in rowGroups" :key="group">
            <button
              v-for="row in groupRows"
              :key="row.id"
              class="history-row"
              hover-class="history-row--pressed"
              :aria-label="`${row.completedAt}，${row.network}，${row.metrics.download.ariaLabel}，${row.metrics.upload.ariaLabel}，${row.metrics.latency.ariaLabel}，查看记录`"
              @tap="openRecord(row.id)"
            >
              <view class="history-row__heading" aria-hidden="true">
                <text class="history-row__time">{{ row.completedAt }}</text>
                <text class="history-row__network">{{ row.network }}</text>
              </view>
              <view aria-hidden="true">
                <SpeedMetrics
                  :download="row.metrics.download"
                  :upload="row.metrics.upload"
                  :latency="row.metrics.latency"
                />
              </view>
            </button>
            <InlineAd
              v-if="adEnabled && group === 0"
              page="history"
              :ad-unit-ids="adUnitIds"
              :content-ready="!readFailed && rows.length > 0"
              :valid-item-count="rows.length"
              :operation-active="operationActive"
              :speed-test-active="speedTestActive"
              :viewport="viewport"
              :layout-revision="layoutRevision"
              :scroll-selector="scrollSelector"
              @layoutchange="restoreScroll"
            />
          </template>
        </view>

        <view class="history-remote">
          <view class="history-remote__heading">
            <text class="history-remote__title">远端本人成绩</text>
            <text class="history-remote__label">{{ remoteLabel }}</text>
          </view>
          <text v-if="remoteStatus === 'unavailable'" class="history-remote__note">
            远端暂不可用。本机历史照常可用；在本机清除记录不会撤回远端成绩。
          </text>
          <template v-else>
            <button
              v-for="row in remoteRows"
              :key="row.resultId"
              class="history-remote__row"
              hover-class="history-remote__row--pressed"
              :aria-label="`${row.completedAt}，${row.publication}，${row.metrics.download.ariaLabel}，${row.metrics.upload.ariaLabel}，${row.metrics.latency.ariaLabel}，查看远端成绩`"
              @tap="openRemoteRecord(row.resultId)"
            >
              <view class="history-remote__row-heading" aria-hidden="true">
                <text class="history-remote__row-time">{{ row.completedAt }}</text>
                <text class="history-remote__row-state">{{ row.publication }}</text>
              </view>
              <view aria-hidden="true">
                <SpeedMetrics
                  :download="row.metrics.download"
                  :upload="row.metrics.upload"
                  :latency="row.metrics.latency"
                />
              </view>
            </button>
            <text v-if="remoteStatus === 'ready' && remoteRows.length === 0" class="history-remote__note">
              这个账号暂无远端成绩。远端只列出已保存的本人成绩，本机记录不会自动变成远端成绩。
            </text>
            <view v-if="remoteStatus === 'failed'" class="history-remote__failure">
              <text class="history-remote__note">暂时未能读取远端成绩。</text>
              <button class="history-remote__action" @tap="refreshRemote">重试</button>
            </view>
            <text v-if="remoteFeedback" class="history-remote__note" aria-live="polite">{{ remoteFeedback }}</text>
            <button
              v-if="remoteNextCursor"
              class="history-remote__action"
              :disabled="remoteLoadingMore"
              @tap="loadMoreRemote"
            >
              {{ remoteLoadingMore ? '加载中…' : '加载更早的远端成绩' }}
            </button>
          </template>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<json>
{
  "navigationBarTitleText": "测速历史",
  "disableScroll": true
}
</json>

<style scoped>
.history {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.history__subtitle {
  display: block;
  padding: 17px 0 4px;
}

.history__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.history__content {
  padding: 0 var(--ps-page-gutter);
}

.history__status {
  margin-top: 75px;
}

.history__status--error {
  margin-top: 16px;
}

.history-row {
  box-sizing: border-box;
  width: 100%;
  min-height: 138px;
  padding: 20px 10px 8px;
  margin: 0;
  color: var(--ps-color-text);
  text-align: left;
  background: transparent;
  border-bottom: 1px solid var(--ps-color-line);
  border-radius: 0;
}

.history-row::after {
  border: 0;
}

.history-row--pressed {
  background: var(--ps-color-accent-soft);
}

.history-row__heading {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  padding: 0 13px 0 4px;
  margin-bottom: 5px;
}

.history-row__time {
  min-width: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  overflow-wrap: anywhere;
}

.history-row__network {
  box-sizing: border-box;
  flex: none;
  min-width: 72px;
  padding: 4px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-accent-soft);
  border-radius: 999px;
}

.history-remote {
  padding: 22px 4px 8px;
  margin-top: 12px;
  border-top: 1px solid var(--ps-color-line);
}

.history-remote__heading {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
}

.history-remote__title {
  font-size: 15px;
  font-weight: 700;
}

.history-remote__label,
.history-remote__note {
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.history-remote__note {
  display: block;
  padding: 8px 0;
}

.history-remote__row {
  box-sizing: border-box;
  width: 100%;
  padding: 14px 6px 6px;
  margin: 0;
  color: var(--ps-color-text);
  text-align: left;
  background: transparent;
  border: 0;
  border-bottom: 1px solid var(--ps-color-line);
  border-radius: 0;
}

.history-remote__row::after {
  border: 0;
}

.history-remote__row--pressed {
  background: var(--ps-color-accent-soft);
}

.history-remote__row-heading {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 5px;
}

.history-remote__row-time {
  min-width: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  overflow-wrap: anywhere;
}

.history-remote__row-state {
  flex: none;
  font-size: 12px;
  color: var(--ps-color-accent);
}

.history-remote__failure {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
}

.history-remote__action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 40px;
  padding: 8px 12px;
  margin: 8px 0 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 20px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-remote__action::after {
  border: 0;
}

.history-remote__failure .history-remote__action {
  flex: none;
  width: auto;
  margin: 0;
}
</style>
