<script setup lang="ts">
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
// 免责句与帖子详情、发帖预览共用同一份（T29 C6）：榜单只标「用户分享」容易被读成
// 平台已验证，这句必须与详情页逐字一致，因此从社区成绩文案模块取。
import { scoreAttachmentReadingsNote } from '../../features/community/score-attachment.ts'
import { localSpeedHistory } from '../../features/history/local-runtime.ts'
import { historyPublication, hubHistoryResults } from '../../features/history/runtime.ts'
import { speedUnitPreference } from '../../features/history/speed-unit-preference.ts'
import { composeAnonymousRankingPage } from '../../features/ranking/anonymous-ranking-page.ts'
import { createRankingWithdrawals } from '../../features/ranking/own-withdrawals.ts'
import { formatRankingMetrics, formatRankingQueryTime, formatRankingTime } from '../../features/ranking/presentation.ts'
import RankingComparison from '../../features/ranking/RankingComparison.vue'
import { boardCopy, withdrawalCopy } from '../../features/ranking/state-copy.ts'
import { hubTrustedRankingPorts } from '../../platform/wechat/hub-runtime.ts'
import { openPage, selectTab, syncTabBar } from '../../platform/wechat/navigation.ts'
import { readWindowLayout } from '../../platform/wechat/window-layout.ts'

definePageJson({ navigationBarTitleText: '排行', disableScroll: true })

const page = composeAnonymousRankingPage({
  origin: import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
  app: import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
  readHistory: localSpeedHistory.list,
  clock: {
    nowMs: Date.now,
    schedule(delayMs, callback) {
      const timer = setTimeout(callback, delayMs)
      return () => clearTimeout(timer)
    },
  },
  // 门控关闭时为 undefined：保持「公开榜单暂不可用」，不发任何请求。
  ...(hubTrustedRankingPorts ? { trusted: hubTrustedRankingPorts } : {}),
})
const snapshot = shallowRef(page.getSnapshot())
// 行内撤回只接 Hub 私存投影的公开标识；没有会话时 available() 为假，页面不出本人行。
const withdrawals = createRankingWithdrawals({
  results: {
    available: () => hubHistoryResults.available(),
    list: input => hubHistoryResults.list(input),
    onChange: listener => hubHistoryResults.onChange(listener),
  },
  flows: {
    prepareWithdraw: resultId => historyPublication.prepareWithdraw(resultId),
    withdraw: review => historyPublication.withdraw(review),
    pendingReceipt: resultId => historyPublication.pendingReceipt(resultId),
    checkReceipt: resultId => historyPublication.checkReceipt(resultId),
  },
})
const withdrawalSnapshot = shallowRef(withdrawals.getSnapshot())
let stopWithdrawals: (() => void) | undefined
const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
let visibility = 0
const pulling = ref(false)
const list = computed(() => snapshot.value.board)
const updated = computed(() => list.value.updatedAtMs === null ? '' : formatRankingQueryTime(list.value.updatedAtMs))
const hasLocalRecord = computed(() => snapshot.value.comparison.reading !== null)
const withdrawnIds = computed(() => withdrawalSnapshot.value.withdrawn)
const ownPublicationIds = computed(() => new Set(withdrawalSnapshot.value.rows.map(row => row.publicationId)))
const rows = computed(() => list.value.items
  .filter(item => !withdrawnIds.value.includes(item.publicationId))
  .map(item => ({
    key: item.publicationId,
    time: formatRankingTime(item.completedAtMs),
    expires: formatRankingTime(item.expiresAtMs),
    metrics: formatRankingMetrics(item, unit.value),
    // 只有 Hub 投影出的公开标识匹配时才算本人行，不按昵称或时间推断。
    own: ownPublicationIds.value.has(item.publicationId),
    preview: {
      completedAtMs: item.completedAtMs,
      downloadBps: item.downloadBps,
      uploadBps: item.uploadBps,
      latencyMs: item.latencyMs,
    },
  })))
const { enabled, adUnitIds, scrollEvent, scrollSelector, viewport, layoutRevision, speedTestActive, operationActive, runOperation, restoreScroll }
  = useInlineAdPlacement('ranking', '.ranking-scroll', () => snapshot.value)
const entries = computed(() => withInlineAdAnchor(rows.value, row => row.key, enabled ? getAdvertisingPlacement('ranking').count : undefined))
const adContentReady = computed(() => list.value.status === 'ready' && !list.value.activity)
const copy = computed(() => boardCopy({
  status: list.value.status,
  activity: list.value.activity,
  failure: list.value.failure,
  failedAction: snapshot.value.failedAction,
  rows: rows.value.length,
  hasLocalRecord: hasLocalRecord.value,
}))

const withdrawalStage = computed(() => withdrawalSnapshot.value.stage)
const withdrawalSheet = computed(() => (withdrawalStage.value === 'idle' ? null : withdrawalCopy[withdrawalStage.value]))
const withdrawalNotice = computed(() => withdrawalSnapshot.value.notice)

function refresh() {
  return page.load('refresh')
}

function openWithdraw(row: { key: string, preview: Parameters<typeof withdrawals.open>[1] }) {
  withdrawals.open(row.key, row.preview)
}

function confirmWithdrawal() {
  const stage = withdrawalStage.value
  if (stage === 'changed') {
    withdrawals.dismissChanged()
    void refresh()
    return
  }
  if (stage === 'unresolved') {
    void withdrawals.retryCheck()
    return
  }
  void withdrawals.confirm().then(() => {
    // 撤回成功后同步刷新公开列表，让远端事实与页面一致。
    if (withdrawalSnapshot.value.stage === 'idle') {
      void refresh()
    }
  })
}

function loadMore() {
  return page.load('more')
}

function retry() {
  const notice = copy.value.notice
  if (notice?.retry === 'more') {
    return loadMore()
  }
  return refresh()
}

async function pullRefresh() {
  if (pulling.value) {
    return
  }
  const current = visibility
  pulling.value = true
  try {
    await refresh()
  }
  finally {
    if (current === visibility) {
      pulling.value = false
    }
  }
}

function hide() {
  visibility++
  pulling.value = false
  stopWithdrawals?.()
  stopWithdrawals = undefined
  withdrawals.reset()
  page.hide()
}

onShow(() => {
  layout.value = readWindowLayout()
  syncTabBar()
  unit.value = speedUnitPreference.getUnit()
  stopWithdrawals?.()
  stopWithdrawals = withdrawals.subscribe(next => withdrawalSnapshot.value = next)
  void withdrawals.refresh()
  page.show(next => snapshot.value = next)
})
onHide(hide)
onUnload(hide)
onResize(() => layout.value = readWindowLayout())
onUnload(() => {
  stopWithdrawals?.()
  stopWithdrawals = undefined
  withdrawals.dispose()
})

async function navigate(destination: 'speed' | 'history') {
  try {
    await runOperation(() => destination === 'speed' ? selectTab('speed') : openPage({ path: 'history/pages/index' }))
  }
  catch {
    wx.showToast({ title: '暂无法打开页面，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme ranking-page" :style="{ paddingBottom: `calc(var(--ps-tab-bar-height) + ${layout.bottomInset}px)` }">
    <AppHeader title="排行" :layout="layout">
      <template #subtitle>
        <view class="ranking-intro">
          <view class="ranking-intro__lines">
            <text>近 7 天完成 · 由用户主动公开</text>
            <text class="ranking-intro__note">所有设备、网络类型和地区一起比</text>
          </view>
          <button class="ranking-control ranking-refresh" :disabled="list.activity === 'refresh'" @tap="refresh">
            {{ list.activity === 'refresh' ? '刷新中' : '刷新' }}
          </button>
        </view>
      </template>
    </AppHeader>

    <scroll-view
      class="ranking-scroll" scroll-y enhanced :show-scrollbar="false" refresher-enabled
      :refresher-triggered="pulling" :bindscroll="scrollEvent" @refresherrefresh="pullRefresh"
    >
      <view class="ranking-content">
        <RankingComparison
          :state="snapshot.comparison" :unit="unit" :confirming="snapshot.confirming"
          :loading="copy.skeleton && !hasLocalRecord" :no-public="list.status === 'empty'"
          @request="page.openComparison()" @dismiss="page.closeComparison()" @send="page.confirmComparison()"
          @measure="navigate('speed')" @retry="page.retryComparison()"
        />
        <view class="ranking-section">
          <view class="ranking-section__head">
            <text class="ranking-title">近期测速记录</text>
            <text v-if="updated" class="ranking-muted">上次更新于 {{ updated }}</text>
          </view>

          <text v-if="copy.refreshNotice" class="ranking-notice" role="status">{{ copy.refreshNotice }}</text>
          <text v-if="withdrawalNotice" class="ranking-notice ranking-notice--alert" role="alert">{{ withdrawalNotice }}</text>
          <!-- 行内仍保留「用户分享」标记；有记录时再补一句非独立验证的说明（规格要求，T29 C6）。 -->
          <text v-if="rows.length" class="ranking-notice ranking-disclosure">{{ scoreAttachmentReadingsNote }}</text>

          <template v-for="{ key, item: row } in entries" :key="key">
            <view v-if="row" class="ranking-row">
              <view class="ranking-row__head">
                <view class="ranking-row__meta">
                  <text class="ranking-row__time">{{ row.time }}</text>
                  <view class="ranking-row__byline">
                    <text class="ranking-row__source">用户分享</text>
                    <text v-if="row.own" class="ranking-row__badge">本人</text>
                  </view>
                  <text class="ranking-row__deadline">截止 {{ row.expires }}</text>
                </view>
                <!-- 右侧组常驻：他人行不渲染按钮但保留占位，左侧内容因此不会横向错位。 -->
                <view class="ranking-row__actions">
                  <button
                    v-if="row.own"
                    class="ranking-control ranking-row__withdraw"
                    :disabled="withdrawalStage !== 'idle'"
                    @tap="openWithdraw(row)"
                  >
                    撤回公开
                  </button>
                </view>
              </view>
              <SpeedMetrics compact :download="row.metrics.download" :upload="row.metrics.upload" :latency="row.metrics.latency" :separated="false" />
            </view>
            <InlineAd
              v-else page="ranking" :ad-unit-ids="adUnitIds" :content-ready="adContentReady"
              :valid-item-count="rows.length" :operation-active="operationActive || snapshot.confirming || snapshot.comparison.status === 'loading'"
              :speed-test-active="speedTestActive" :viewport="viewport"
              :layout-revision="layoutRevision" :scroll-selector="scrollSelector"
              @layoutchange="restoreScroll"
            />
          </template>

          <view v-if="copy.skeleton" class="ranking-skeletons" aria-hidden="true">
            <view v-for="slot in [1, 2, 3]" :key="slot" class="ranking-skeleton">
              <view class="ranking-skeleton__line" />
              <view class="ranking-skeleton__block" />
            </view>
          </view>

          <view v-else-if="copy.empty" class="ranking-card ranking-card--empty" role="status">
            <view class="ranking-card__icon" aria-hidden="true" />
            <text class="ranking-card__title">{{ copy.empty.title }}</text>
            <text class="ranking-muted">{{ copy.empty.detail }}</text>
            <button v-if="copy.empty.history" class="ranking-control ranking-history" @tap="navigate('history')">查看测速历史</button>
          </view>

          <view v-else-if="copy.notice" class="ranking-card ranking-card--notice" role="status">
            <view class="ranking-card__text">
              <text class="ranking-card__title">{{ copy.notice.title }}</text>
              <text v-if="copy.notice.detail" class="ranking-muted">{{ copy.notice.detail }}</text>
            </view>
            <view v-if="copy.notice.retry || copy.notice.history" class="ranking-card__actions">
              <button v-if="copy.notice.retry" class="ranking-control ranking-retry" @tap="retry">{{ copy.notice.retryLabel }}</button>
              <button v-if="copy.notice.history" class="ranking-control ranking-history" @tap="navigate('history')">查看测速历史</button>
            </view>
          </view>

          <button
            v-if="!copy.skeleton && (list.activity === 'more' || (list.canLoadMore && !list.failure))"
            class="ranking-control ranking-more" :disabled="!!list.activity" @tap="loadMore"
          >
            {{ list.activity === 'more' ? '正在加载…' : '加载更早记录' }}
          </button>
        </view>
      </view>
    </scroll-view>

    <ActionOverlay
      :open="withdrawalSheet !== null"
      kind="sheet"
      :title="withdrawalSheet?.title ?? '撤回公开成绩'"
      :description="withdrawalSheet?.description"
      :bottom-inset="layout.bottomInset"
      :busy="withdrawalStage === 'busy'"
      :covered="false"
      :close-label="withdrawalSheet?.close"
      :confirm-label="withdrawalSheet?.confirm"
      :confirm-disabled="withdrawalStage === 'busy'"
      :confirm-tone="withdrawalStage === 'confirm' || withdrawalStage === 'changed' ? 'primary' : 'outline'"
      @close="withdrawals.close()"
      @confirm="confirmWithdrawal()"
    />
  </view>
</template>

<style scoped>
.ranking-page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.ranking-scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.ranking-content {
  padding: 5px var(--ps-page-gutter) 18px;
}

.ranking-intro {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
}

.ranking-intro__lines {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  padding-top: 3px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.ranking-intro__note {
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.ranking-refresh {
  flex: none;
  width: 76px;
  min-height: 44px;
  padding: 0;
  font-size: 14px;
  text-align: center;
}

.ranking-section {
  margin-top: 16px;
}

.ranking-section__head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 6px;
}

.ranking-title {
  font-size: 20px;
  font-weight: 700;
}

.ranking-muted {
  font-size: 12px;
  line-height: 17px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.ranking-notice {
  display: block;
  padding: 2px 0 6px;
  font-size: 12px;
  font-weight: 500;
  line-height: 19px;
  color: var(--ps-color-muted);
}

.ranking-disclosure {
  font-weight: 400;
}

.ranking-notice--alert {
  color: var(--ps-color-alert);
}

.ranking-row {
  padding: 8px 0 2px;
  border-bottom: 1px solid var(--ps-color-line);
}

/*
 * 行头分成左侧信息组与右侧动作组，两端对齐：撤回是行级动作，不再跟在截止时间后面
 * 流式排列。右侧组在他人行仍然存在（空内容），因此本人与他人行的左组基线一致。
 */
.ranking-row__head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 0 12px;
}

.ranking-row__meta {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  overflow-wrap: anywhere;
}

.ranking-row__actions {
  display: flex;
  flex: none;
  align-items: flex-start;
}

.ranking-row__time {
  font-size: 13px;
  font-weight: 700;
}

.ranking-row__byline {
  display: flex;
  gap: 8px;
  align-items: center;
  overflow-wrap: anywhere;
}

.ranking-row__source {
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-text);
}

.ranking-row__badge {
  flex: none;
  padding: 1px 6px;
  font-size: 11px;
  font-weight: 700;
  line-height: 16px;
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-radius: 6px;
}

.ranking-row__withdraw {
  min-height: 36px;
  font-size: 12px;
}

.ranking-row__deadline {
  font-size: 11px;
  line-height: 16px;
  color: var(--ps-color-muted);
}

.ranking-skeletons {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 4px;
}

.ranking-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-skeleton__line {
  width: 130px;
  height: 16px;
  background: var(--ps-color-neutral);
  border-radius: 8px;
}

.ranking-skeleton__block {
  height: 44px;
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.ranking-card {
  display: flex;
  flex-wrap: wrap;
  margin-top: 4px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-card--empty {
  flex-direction: column;
  gap: 6px;
  align-items: center;
  padding: 26px 20px 22px;
  text-align: center;
}

.ranking-card__icon {
  width: 30px;
  height: 30px;
  margin-bottom: 6px;
  background: var(--ps-color-accent);
  -webkit-mask: url('../../assets/shared/speed-activity.svg') center / contain no-repeat;
  mask: url('../../assets/shared/speed-activity.svg') center / contain no-repeat;
}

.ranking-card__text {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 12px 0 12px 14px;
}

.ranking-card__title {
  font-size: 22px;
  font-weight: 700;
  line-height: 31px;
}

.ranking-card--notice .ranking-card__title {
  font-size: 14px;
  line-height: 21px;
}

/* 状态卡：说明在左、动作在右，按钮与卡片垂直居中（Figma 44:1434 / 44:1485）。
   `margin-left: auto` 让动作区始终贴右；原先给 60% 基线宽度会让两个按钮
   挤在文字块旁边，看起来像卡在边框上。 */
.ranking-card--notice {
  flex-wrap: nowrap;
  align-items: stretch;
}

.ranking-card__actions {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  padding: 12px 14px 12px 0;
  margin-left: auto;
}

.ranking-card__actions .ranking-control {
  flex: none;
  width: auto;
  min-width: 0;
  padding: 0 13px;
  text-align: center;
  white-space: nowrap;
}

.ranking-control {
  box-sizing: border-box;

  /* 用 flex 同时完成水平与垂直居中。只写 text-align 时文案只水平居中，
     垂直方向仍贴按钮上沿——原生 button 的内容框不随 min-height 自动居中。 */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 6px 13px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  text-align: center;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.ranking-control::after {
  border: 0;
}

.ranking-control[disabled] {
  color: var(--ps-color-muted);
}

/* 空态入口按 Figma 12:6256 的 166px 外框，文案在框内居中。 */
.ranking-card--empty .ranking-control {
  box-sizing: border-box;
  flex: none;
  width: 166px;
  padding: 0 8px;
  margin-top: 6px;
  font-size: 14px;
  text-align: center;
  white-space: nowrap;
}

.ranking-more {
  margin: 10px auto 0;
}
</style>
