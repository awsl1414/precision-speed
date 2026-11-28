<script setup lang="ts">
import type { SpeedHistoryRecord } from '../../features/history/index'
import { computed, onResize, onShow, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import HistoryStatus from '../../features/history/components/HistoryStatus.vue'
import { formatHistoryMetrics, formatHistoryTime, historyNetworkLabels } from '../../features/history/format'
import { speedHistory, speedUnitPreference } from '../../features/history/runtime'
import { goBack, openPage, selectTab } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const records = ref<readonly SpeedHistoryRecord[]>([])
const readFailed = ref(false)

const rows = computed(() => records.value.map(record => ({
  id: record.id,
  completedAt: formatHistoryTime(record.completedAt, ' · '),
  network: historyNetworkLabels[record.networkType],
  metrics: formatHistoryMetrics(record, unit.value),
})))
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

function refresh() {
  const result = speedHistory.list()
  readFailed.value = result.status === 'read-failed'
  records.value = result.status === 'ready' ? result.value : []
}

onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  refresh()
})

onResize(() => {
  layout.value = readWindowLayout()
})

async function openRecord(id: string) {
  try {
    await runOperation(() => openPage({ path: 'pages/history/detail', query: { id } }))
  }
  catch {
    wx.showToast({ title: '暂无法打开记录，请重试', icon: 'none' })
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
            title="暂未读取测速历史"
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
</style>
