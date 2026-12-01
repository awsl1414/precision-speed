<script setup lang="ts">
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { localSpeedHistory } from '../../features/history/local-runtime.ts'
import { speedUnitPreference } from '../../features/history/speed-unit-preference.ts'
import { composeAnonymousRankingPage } from '../../features/ranking/anonymous-ranking-page.ts'
import { formatRankingMetrics, formatRankingQueryTime, formatRankingTime } from '../../features/ranking/presentation.ts'
import RankingComparison from '../../features/ranking/RankingComparison.vue'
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
const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
let visibility = 0
const pulling = ref(false)
const list = computed(() => snapshot.value.board)
const updated = computed(() => list.value.updatedAtMs === null ? '' : formatRankingQueryTime(list.value.updatedAtMs))
const rows = computed(() => list.value.items.map(item => ({
  key: item.publicationId,
  node: item.nodeLabel,
  time: formatRankingTime(item.completedAtMs),
  expires: formatRankingTime(item.expiresAtMs),
  metrics: formatRankingMetrics(item, unit.value),
})))
const { enabled, adUnitIds, scrollEvent, scrollSelector, viewport, layoutRevision, speedTestActive, operationActive, runOperation, restoreScroll }
  = useInlineAdPlacement('ranking', '.ranking-scroll', () => snapshot.value)
const entries = computed(() => withInlineAdAnchor(rows.value, row => row.key, enabled ? getAdvertisingPlacement('ranking').count : undefined))
const adContentReady = computed(() => list.value.status === 'ready' && !list.value.activity)
const retryMore = computed(() => list.value.status === 'stale' && snapshot.value.failedAction === 'more' && list.value.canLoadMore)
const listMessage = computed(() => {
  switch (list.value.status) {
    case 'unconfigured': return '公开榜单暂不可用'
    case 'idle':
    case 'loading': return '正在加载近期测速记录…'
    case 'expired': return '上次查询的成绩已到期，请刷新。'
    case 'ready': return !rows.value.length && !list.value.activity ? '当前已加载的记录均已到期或不可展示，可继续加载更早记录。' : ''
    case 'stale': return snapshot.value.failedAction === 'more' ? '加载更早记录失败，下方为上次查询结果。' : '刷新失败，下方为上次查询结果。'
    case 'failed': return list.value.failure?.kind === 'clock' ? '无法确认成绩是否到期，请检查设备时间。' : '近期测速记录加载失败'
    default: return ''
  }
})

function refresh() {
  return page.load('refresh')
}

function loadMore() {
  return page.load('more')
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
  page.hide()
}

onShow(() => {
  layout.value = readWindowLayout()
  syncTabBar()
  unit.value = speedUnitPreference.getUnit()
  page.show(next => snapshot.value = next)
})
onHide(hide)
onUnload(hide)
onResize(() => layout.value = readWindowLayout())

async function navigate(destination: 'speed' | 'history') {
  try {
    await runOperation(() => destination === 'speed' ? selectTab('speed') : openPage({ path: 'pages/history/index' }))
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
        <view class="ranking-toolbar">
          <text>近 7 天完成 · 由用户主动公开</text>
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
          @request="page.openComparison()" @dismiss="page.closeComparison()" @send="page.confirmComparison()" @measure="navigate('speed')"
        />
        <view class="ranking-status">
          <text class="ranking-muted">确认本人公开状态或撤回，请前往测速历史。</text>
          <button class="ranking-control ranking-history" @tap="navigate('history')">查看测速历史</button>
        </view>
        <view class="ranking-section">
          <view class="ranking-toolbar">
            <text class="ranking-title">近期测速记录</text>
            <text v-if="updated" class="ranking-muted">上次刷新 {{ updated }}</text>
          </view>
          <text class="ranking-muted">用户分享的设备读数，未经测速服务独立验证。</text>
          <view v-if="listMessage" class="ranking-status" role="status">
            <text>{{ listMessage }}</text>
            <button v-if="retryMore" class="ranking-control ranking-retry-more" @tap="loadMore">重试加载</button>
            <button
              v-else-if="!list.activity && list.status !== 'idle' && list.status !== 'loading' && list.status !== 'ready'"
              class="ranking-control ranking-retry" @tap="refresh"
            >
              重试列表
            </button>
          </view>
          <view v-else-if="list.status === 'empty' && !list.activity" class="ranking-status">
            <text>暂无公开成绩</text>
            <text class="ranking-muted">近 7 天内完成并主动公开的成绩会显示在这里。</text>
          </view>

          <template v-for="{ key, item: row } in entries" :key="key">
            <view v-if="row" class="ranking-row">
              <view class="ranking-row__heading">
                <text class="ranking-row__node">{{ row.node }} · 用户分享</text>
                <text class="ranking-muted">完成 {{ row.time }} · 截止 {{ row.expires }}</text>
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
          <button
            v-if="list.activity === 'more' || (list.canLoadMore && !list.failure)"
            class="ranking-control ranking-more" :disabled="!!list.activity" @tap="loadMore"
          >
            {{ list.activity === 'more' ? '正在加载…' : '加载更早记录' }}
          </button>
        </view>
      </view>
    </scroll-view>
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

.ranking-section {
  margin-top: 16px;
}

.ranking-toolbar,
.ranking-status {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  justify-content: space-between;
}

.ranking-toolbar {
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

.ranking-row {
  padding: 8px 0 2px;
  border-bottom: 1px solid var(--ps-color-line);
}

.ranking-row__heading {
  display: flex;
  flex-direction: column;
  padding: 0 12px;
  overflow-wrap: anywhere;
}

.ranking-row__node {
  font-size: 14px;
  font-weight: 700;
}

.ranking-status {
  padding: 10px 13px;
  margin-top: 12px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.ranking-control {
  box-sizing: border-box;
  min-height: 44px;
  padding: 6px 13px;
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--ps-color-accent);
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

.ranking-more {
  margin: 10px auto 0;
}
</style>
