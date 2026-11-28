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
const withdrawalTime = ref<number | undefined>(undefined)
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
  const stopPage = page.subscribe(next => snapshot.value = next)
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
  if (action.value) {
    return
  }
  const flow = createRankListWithdrawal(item)
  if (!flow) {
    retryList()
    return
  }
  withdrawalTime.value = item.finishedAtMs
  confirmation.open('withdraw', flow)
  syncTabBar(true)
}

function closeWithdrawal() {
  confirmation.close()
  syncTabBar()
}

async function confirmWithdrawal() {
  const result = await confirmation.confirm()
  if (result?.status === 'complete' && result.publication) {
    page.applyPublicationStatus(result.publication)
    void page.refreshComparison()
    syncTabBar()
  }
  if (result?.status === 'expired' || result?.status === 'stale') {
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
          <button class="ranking-control ranking-control--outline" :disabled="list.activity === 'refresh'" @tap="refresh">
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

          <view v-if="list.failure && (!rows.length || failedRequest === 'refresh')" class="ranking-status">
            <view class="ranking-status__copy">
              <text class="ranking-status__title">{{ rows.length ? '刷新失败' : '近期测速记录加载失败' }}</text>
              <text v-if="rows.length" class="ranking-muted">仍显示上次查询中未到期的记录。</text>
            </view>
            <button class="ranking-control" @tap="retryList">重试列表</button>
          </view>
          <view v-else-if="!rows.length && (list.activity || list.updatedAtMs === null)" class="ranking-status">
            <text class="ranking-muted">正在加载近期测速记录…</text>
          </view>
          <view v-else-if="!rows.length" class="ranking-status">
            <text class="ranking-muted">近 7 天暂无公开测速记录</text>
            <button v-if="hasComparisonRecord" class="ranking-control" @tap="navigate('history')">查看测速历史</button>
          </view>

          <template v-for="{ key, item: row } in entries" :key="key">
            <view v-if="row" class="ranking-row">
              <view class="ranking-row__header">
                <view class="ranking-row__info">
                  <text class="ranking-row__time">{{ row.time }}</text>
                  <text class="ranking-muted">{{ row.network }}<template v-if="row.item.deviceModel"> · {{ row.item.deviceModel }}</template></text>
                </view>
                <view v-if="row.item.mine" class="ranking-row__owner">
                  <text class="ranking-row__mine">本人</text>
                  <button
                    v-if="row.item.mineRevision"
                    class="ranking-control"
                    :disabled="!!action"
                    @tap="withdraw(row.item)"
                  >
                    撤回
                  </button>
                </view>
              </view>
              <view class="ranking-row__source">
                <text class="ranking-muted">{{ row.item.nodeLabel }}</text>
                <text class="ranking-muted">用户分享</text>
              </view>
              <SpeedMetrics :download="row.metrics.download" :upload="row.metrics.upload" :latency="row.metrics.latency" />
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
            <text class="ranking-status__title">更早记录加载失败</text>
            <button class="ranking-control" @tap="loadMore">重试加载更多</button>
          </view>
          <button
            v-else-if="list.nextCursor && (!list.failure || list.activity)"
            class="ranking-control ranking-control--more"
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
      :withdrawal-time="withdrawalTime"
      :unit="unit"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :feedback="feedback"
      :can-publish="false"
      :confirm-disabled="blocked"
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
  justify-content: space-between;
  padding-bottom: 10px;
}

.ranking-intro__copy,
.ranking-row__info,
.ranking-status__copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ranking-intro__copy {
  gap: 2px;
  padding: 3px 0;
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
  padding: 12px 0 0;
  border-bottom: 1px solid var(--ps-color-line);
}

.ranking-row__header {
  padding: 0 12px;
}

.ranking-row__time {
  font-size: 14px;
  font-weight: 700;
  line-height: 20px;
}

.ranking-row__owner,
.ranking-row__source {
  display: flex;
  gap: 8px;
  align-items: center;
}

.ranking-row__source {
  flex-wrap: wrap;
  padding: 0 12px;
}

.ranking-row__mine {
  padding: 3px 9px;
  font-size: 11px;
  line-height: 18px;
  color: var(--ps-color-positive);
  background: var(--ps-color-positive-soft);
  border-radius: 14px;
}

.ranking-control {
  flex: none;
  min-height: 44px;
  padding: 0 10px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 42px;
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
  min-width: 78px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
}

.ranking-control--more {
  width: 100%;
  margin-top: 8px;
}

.ranking-status {
  min-height: 44px;
  padding: 6px 12px;
  margin-top: 8px;
  background: var(--ps-color-panel);
  border-radius: 10px;
}

.ranking-status__title {
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}
</style>
