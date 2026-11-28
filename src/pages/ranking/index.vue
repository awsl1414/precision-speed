<script setup lang="ts">
import type { RankListItem } from '../../features/ranking/index.ts'
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import HistoryPublicationSheet from '../../features/history/components/HistoryPublicationSheet.vue'
import { historyNetworkLabels } from '../../features/history/format.ts'
import { speedUnitPreference } from '../../features/history/runtime.ts'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { formatRankingMetrics, formatRankingQueryTime, formatRankingTime } from '../../features/ranking/presentation.ts'
import { createRankListWithdrawal, rankingRuntime } from '../../features/ranking/ranking-runtime.ts'
import RankingComparison from '../../features/ranking/RankingComparison.vue'
import { useRankingConfirmation } from '../../features/ranking/use-confirmation.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { openPage, selectTab, syncTabBar } from '../../platform/wechat/navigation.ts'
import { readWindowLayout } from '../../platform/wechat/window-layout.ts'

definePageJson({ navigationBarTitleText: '排行', disableScroll: true })

const { page } = rankingRuntime
const { identity } = cloudRuntime
const snapshot = shallowRef(page.getSnapshot())
const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const confirmation = useRankingConfirmation()
const { action, busy, prompt, feedback, blocked } = confirmation
const pulling = ref(false)
const withdrawalRecord = shallowRef<Readonly<RankListItem> | undefined>(undefined)
const withdrawalIssue = ref<'stale' | 'unknown'>()
const withdrawalState = computed(() => busy.value ? 'pending' : withdrawalIssue.value)
const withdrawalsNeedingRefresh = ref<readonly string[]>([])
const failedRequest = ref<'refresh' | 'more'>('refresh')
let disconnect: (() => void) | undefined

const list = computed(() => snapshot.value.list)
const hasComparisonRecord = computed(() => 'record' in snapshot.value.comparison)
const updated = computed(() => list.value.updatedAtMs === null ? '' : formatRankingQueryTime(list.value.updatedAtMs))
const rows = computed(() => list.value.items.map(item => ({
  item,
  time: formatRankingTime(item.finishedAtMs),
  network: historyNetworkLabels[item.networkType],
  metrics: formatRankingMetrics(item, unit.value),
  withdrawalNeedsRefresh: withdrawalsNeedingRefresh.value.includes(item.recordId),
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
} = useInlineAdPlacement('ranking', '.ranking-scroll', () => [snapshot.value, unit.value])
const { count: adAfter } = getAdvertisingPlacement('ranking')
const entries = computed(() => withInlineAdAnchor(rows.value, row => row.item.recordId, adEnabled ? adAfter : undefined))
const adContentReady = computed(() => list.value.updatedAtMs !== null
  && list.value.activity !== 'refresh'
  && !(list.value.failure && failedRequest.value === 'refresh'))

function stopUpdates() {
  disconnect?.()
  disconnect = undefined
  pulling.value = false
  confirmation.close()
}

async function refresh() {
  failedRequest.value = 'refresh'
  await page.refresh()
}

async function pullRefresh() {
  if (pulling.value) {
    return
  }
  pulling.value = true
  try {
    await refresh()
  }
  finally {
    pulling.value = false
  }
}

function retryList() {
  failedRequest.value = 'refresh'
  void page.refreshList()
}

function loadMore() {
  if (list.value.nextCursor && !list.value.activity) {
    failedRequest.value = 'more'
    void page.loadMore()
  }
}

function reachBottom() {
  if (!list.value.failure) {
    loadMore()
  }
}

onShow(() => {
  stopUpdates()
  layout.value = readWindowLayout()
  syncTabBar()
  unit.value = speedUnitPreference.getUnit()
  const stopPage = page.subscribe((next) => {
    if (snapshot.value.list.activity === 'refresh' && !next.list.activity && !next.list.failure
      && snapshot.value.list.items !== next.list.items) {
      withdrawalsNeedingRefresh.value = []
    }
    snapshot.value = next
  })
  const stopUnit = speedUnitPreference.subscribe(() => unit.value = speedUnitPreference.getUnit())
  let token = identity.currentCredential()?.sessionToken
  const stopIdentity = identity.subscribe(() => {
    const next = identity.currentCredential()?.sessionToken
    if (next !== token) {
      token = next
      retryList()
    }
  })
  disconnect = () => {
    stopPage()
    stopUnit()
    stopIdentity()
  }
  void identity.refreshSession()
  void refresh()
})
onHide(stopUpdates)
onUnload(stopUpdates)
onResize(() => layout.value = readWindowLayout())

async function navigate(destination: 'speed' | 'history') {
  try {
    await runOperation(() => destination === 'speed' ? selectTab('speed') : openPage({ path: 'pages/history/index' }))
  }
  catch {
    wx.showToast({ title: '暂无法打开页面，请重试', icon: 'none' })
  }
}

function withdraw(item: Readonly<RankListItem>) {
  if (action.value || withdrawalsNeedingRefresh.value.includes(item.recordId)) {
    return
  }
  const flow = createRankListWithdrawal(item)
  if (!flow) {
    retryList()
    return
  }
  withdrawalRecord.value = item
  withdrawalIssue.value = undefined
  confirmation.open('withdraw', flow)
  syncTabBar(true)
}

function closeWithdrawal() {
  const recordId = withdrawalRecord.value?.recordId
  withdrawalRecord.value = undefined
  withdrawalIssue.value = undefined
  confirmation.close()
  syncTabBar()
  if (recordId !== undefined && withdrawalsNeedingRefresh.value.includes(recordId)) {
    retryList()
  }
}

async function confirmWithdrawal() {
  if (withdrawalIssue.value === 'stale') {
    closeWithdrawal()
    return
  }
  withdrawalIssue.value = undefined
  const result = await confirmation.confirm()
  if (result?.status === 'complete' && result.publication) {
    page.applyPublicationStatus(result.publication)
    void page.refreshComparison()
    syncTabBar()
  }
  if (result?.status === 'stale' || result?.status === 'unknown') {
    withdrawalIssue.value = result.status
    const recordId = withdrawalRecord.value?.recordId
    if (recordId !== undefined && !withdrawalsNeedingRefresh.value.includes(recordId)) {
      withdrawalsNeedingRefresh.value = [...withdrawalsNeedingRefresh.value, recordId]
    }
  }
  if (result?.status === 'expired') {
    retryList()
  }
}
</script>

<template>
  <view class="ps-theme ranking-page" :style="{ paddingBottom: `calc(var(--ps-tab-bar-height) + ${layout.bottomInset}px)` }">
    <AppHeader title="排行" :layout="layout">
      <template #subtitle>
        <view class="ranking-intro">
          <view class="ranking-intro__copy">
            <text>近 7 天完成 · 由用户主动公开</text>
            <text>近期记录汇总不同设备、网络和地区</text>
          </view>
          <button class="ranking-control ranking-control--outline ranking-intro__refresh" :disabled="list.activity === 'refresh'" @tap="refresh">
            {{ list.activity === 'refresh' ? '刷新中' : '刷新' }}
          </button>
        </view>
      </template>
    </AppHeader>

    <scroll-view
      class="ranking-scroll"
      :aria-hidden="!!action"
      :scroll-y="!action" enhanced :show-scrollbar="false"
      :refresher-enabled="!action" :refresher-triggered="pulling"
      :bindscroll="scrollEvent"
      @refresherrefresh="pullRefresh" @scrolltolower="reachBottom"
    >
      <view class="ranking-content">
        <RankingComparison :state="snapshot.comparison" :unit="unit" @retry="page.refreshComparison()" @measure="navigate('speed')" />

        <view class="ranking-section">
          <view class="ranking-section__header">
            <text class="ranking-section__title">近期测速记录</text>
            <text v-if="updated" class="ranking-muted">数据更新于 {{ updated }}</text>
          </view>
          <text v-if="rows.length" class="ranking-muted">用户分享的设备读数，未经测速服务独立验证。</text>

          <view v-if="list.failure && rows.length && failedRequest === 'refresh'" class="ranking-status ranking-status--cached">
            <text class="ranking-status__copy">刷新失败，已保留有效记录</text>
            <button class="ranking-control ranking-control--outline" @tap="retryList">重试列表</button>
          </view>
          <view v-else-if="list.failure && !rows.length" class="ranking-status">
            <view class="ranking-status__copy">
              <text class="ranking-status__title">近期测速记录加载失败</text>
              <text class="ranking-muted">请稍后重试。</text>
            </view>
            <button class="ranking-control ranking-control--outline" @tap="retryList">重试列表</button>
          </view>
          <view v-else-if="!rows.length && (list.activity || list.updatedAtMs === null)" class="ranking-status">
            <text class="ranking-muted">正在加载近期测速记录…</text>
          </view>
          <view v-else-if="!rows.length" class="ranking-empty" :class="{ 'ranking-empty--with-action': hasComparisonRecord }">
            <view class="ranking-empty__icon" aria-hidden="true" />
            <text class="ranking-empty__title">暂无公开成绩</text>
            <text class="ranking-empty__description">
              {{ hasComparisonRecord ? '你可以从测速历史中选择一条成绩公开。' : '近 7 天内完成并主动公开的成绩会显示在这里。' }}
            </text>
            <button v-if="hasComparisonRecord" class="ranking-control ranking-control--outline ranking-empty__action" @tap="navigate('history')">
              查看测速历史
            </button>
          </view>

          <template v-for="{ key, item: row } in entries" :key="key">
            <view v-if="row" class="ranking-row">
              <view class="ranking-row__header">
                <view class="ranking-row__info">
                  <text class="ranking-row__time">{{ row.time }}</text>
                  <text class="ranking-muted ranking-row__device">{{ row.network }}<template v-if="row.item.deviceModel"> · {{ row.item.deviceModel }}</template></text>
                  <text class="ranking-row__source">{{ row.item.nodeLabel }} · 用户分享</text>
                </view>
                <view v-if="row.item.mine" class="ranking-row__owner">
                  <text class="ranking-row__mine">本人</text>
                  <button
                    v-if="row.item.mineRevision"
                    class="ranking-control ranking-control--withdraw"
                    :disabled="!!action || row.withdrawalNeedsRefresh"
                    @tap="withdraw(row.item)"
                  >
                    <text>撤回公开</text>
                  </button>
                </view>
              </view>
              <SpeedMetrics compact :download="row.metrics.download" :upload="row.metrics.upload" :latency="row.metrics.latency" :separated="false" />
            </view>
            <InlineAd
              v-else
              page="ranking"
              :ad-unit-ids="adUnitIds"
              :content-ready="adContentReady"
              :valid-item-count="rows.length"
              :operation-active="operationActive || !!action || !!prompt || busy"
              :speed-test-active="speedTestActive"
              :viewport="viewport"
              :layout-revision="layoutRevision"
              :scroll-selector="scrollSelector"
              @layoutchange="restoreScroll"
            />
          </template>

          <view v-if="rows.length && list.failure && failedRequest === 'more'" class="ranking-status">
            <view class="ranking-status__copy">
              <text class="ranking-status__title">更早记录加载失败</text>
              <text class="ranking-muted">已加载的记录仍可查看。</text>
            </view>
            <button class="ranking-control ranking-control--outline" @tap="loadMore">重试加载</button>
          </view>
          <button
            v-else-if="list.nextCursor && (!list.failure || list.activity)"
            class="ranking-control ranking-control--outline ranking-control--more"
            :disabled="!!list.activity"
            @tap="loadMore"
          >
            {{ list.activity === 'more' ? '正在加载…' : '加载更早记录' }}
          </button>
        </view>
      </view>
    </scroll-view>

    <HistoryPublicationSheet
      v-if="action"
      action="withdraw"
      :preview="null"
      :withdrawal-time="withdrawalRecord && withdrawalRecord.finishedAtMs"
      :withdrawal-state="withdrawalState"
      :unit="unit"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :feedback="feedback"
      :can-publish="false"
      :confirm-disabled="blocked && withdrawalIssue !== 'stale'"
      @close="closeWithdrawal"
      @confirm="confirmWithdrawal"
    />
    <IdentityLogin :prompt="prompt" @login="confirmation.login()" @cancel="confirmation.cancelLogin()" />
  </view>
</template>

<style scoped>
.ranking-page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.ranking-intro {
  display: flex;
  gap: 12px;
  align-items: center;
  padding-bottom: 11px;
}

.ranking-intro__copy,
.ranking-row__info,
.ranking-status__copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ranking-intro__copy {
  flex: 1;
  gap: 2px;
  overflow-wrap: anywhere;
}

.ranking-intro__copy text + text {
  font-size: 12px;
}

.ranking-scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.ranking-content {
  padding: 5px var(--ps-page-gutter) 18px;
}

.ranking-section {
  margin-top: 16px;
}

.ranking-section__header,
.ranking-row__header,
.ranking-status {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
  justify-content: space-between;
}

.ranking-section__header {
  margin-bottom: 4px;
}

.ranking-section__title {
  font-size: 20px;
  font-weight: 700;
  line-height: 28px;
}

.ranking-muted {
  font-size: 12px;
  line-height: 17px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.ranking-row {
  padding: 5px 0 2px;
  border-bottom: 1px solid var(--ps-color-line);
}

.ranking-row + .ranking-row {
  margin-top: 9px;
}

.ranking-row__header {
  align-items: flex-start;
  padding: 0 8px 0 13px;
}

.ranking-row__info {
  flex: 1 1 120px;
}

.ranking-row__time {
  font-size: 13px;
  font-weight: 700;
  line-height: 19px;
}

.ranking-row__owner {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
  max-width: 100%;
  margin-left: auto;
}

.ranking-row__source {
  font-size: 11px;
  line-height: 16px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.ranking-row__device {
  font-size: 13px;
}

.ranking-row__mine {
  padding: 4px 10px;
  font-size: 11px;
  font-weight: 500;
  line-height: 18px;
  color: var(--ps-color-positive);
  white-space: nowrap;
  background: var(--ps-color-positive-soft);
  border-radius: 13px;
}

.ranking-control {
  box-sizing: border-box;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: fit-content;
  max-width: 100%;
  min-height: 44px;
  padding: 6px 13px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 20px;
  color: var(--ps-color-accent);
  background: transparent;
  border-radius: 10px;
}

.ranking-control::after {
  border: 0;
}

.ranking-control[disabled] {
  color: var(--ps-color-muted);
}

.ranking-control--outline {
  min-width: 100px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
}

.ranking-intro__refresh {
  width: 76px;
  min-width: 0;
  padding-right: 8px;
  padding-left: 8px;
  font-size: 14px;
}

.ranking-control--withdraw {
  padding: 0;
  font-size: 12px;
}

.ranking-control--withdraw text {
  box-sizing: border-box;
  min-width: 76px;
  padding: 3px 10px;
  white-space: nowrap;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 8px;
}

.ranking-control--more {
  width: 184px;
  margin: 10px auto 0;
  font-size: 14px;
}

.ranking-status {
  box-sizing: border-box;
  gap: 8px 12px;
  min-height: 90px;
  padding: 12px 13px;
  margin-top: 12px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-status__copy {
  flex: 1 1 142px;
  gap: 4px;
}

.ranking-status--cached {
  min-height: 0;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 500;
  line-height: 17px;
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
  border-color: transparent;
  border-radius: 10px;
}

.ranking-status__title {
  font-size: 14px;
  font-weight: 700;
  line-height: 20px;
}

.ranking-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 26px 12px 15px;
  margin-top: 8px;
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-empty--with-action {
  padding-bottom: 11px;
}

.ranking-empty__icon {
  width: 30px;
  height: 30px;
  background: var(--ps-color-accent);
  -webkit-mask: url('../../assets/shared/speed-activity.svg') center / contain no-repeat;
  mask: url('../../assets/shared/speed-activity.svg') center / contain no-repeat;
}

.ranking-empty__title,
.ranking-empty__description {
  display: flex;
  align-items: center;
  justify-content: center;
}

.ranking-empty__title {
  min-height: 35px;
  margin-top: 12px;
  font-size: 22px;
  font-weight: 700;
  line-height: 31px;
}

.ranking-empty__description {
  max-width: 302px;
  min-height: 46px;
  margin-top: 6px;
  font-size: 13px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.ranking-empty__action {
  width: 166px;
  margin-top: 10px;
  font-size: 14px;
}
</style>
