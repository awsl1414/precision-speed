<script setup lang="ts">
import type { ReportItem } from '../../../shared/cloud/moderation.ts'
import type { CommunityPageState } from '../../features/community/pager.ts'
import { computed, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { formatCommunityTime } from '../../features/community/index.ts'
import { createCommunityPager } from '../../features/community/pager.ts'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { ModerationError } from '../../features/moderation/client.ts'
import ModerationGate from '../../features/moderation/ModerationGate.vue'
import ModerationStatus from '../../features/moderation/ModerationStatus.vue'
import { describeModerationError, reportReasonLabel, reportStatusLabel } from '../../features/moderation/presentation.ts'
import { moderation } from '../../features/moderation/runtime.ts'
import { useModerationAccess } from '../../features/moderation/use-moderation-access.ts'
import { goBack, openPage, selectTab } from '../../platform/wechat/navigation.ts'
import { readWindowLayout } from '../../platform/wechat/window-layout.ts'

definePageJson({ navigationBarTitleText: '举报处理', disableScroll: true })

const layout = ref(readWindowLayout())
const { state: access, login, run, isChecking, confirmLogin, cancelLogin } = useModerationAccess()
const page = ref<CommunityPageState<ReportItem>>({ items: [], status: 'loading', hasMore: false })
const pageError = ref('')
const opening = ref(false)
const groups = computed(() => [
  { state: 'pending', title: '待处理的举报', items: page.value.items.filter(item => item.state === 'pending') },
  { state: 'processed', title: '已处理的举报', items: page.value.items.filter(item => item.state === 'processed') },
].filter(group => group.items.length))

const pager = createCommunityPager(
  async (cursor) => {
    const result = await run(token => moderation.list({ cursor }, token))
    if (!result) {
      throw new ModerationError({ code: 'AUTH_REQUIRED', retryable: false })
    }
    return result
  },
  item => item.reportId,
  (state, error) => {
    page.value = state
    pageError.value = describeModerationError(error, '请稍后重试。')
  },
)

function reload() {
  if (isChecking()) {
    return
  }
  access.value = { phase: 'checking' }
  void pager.reset()
}

onShow(() => {
  layout.value = readWindowLayout()
  reload()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(pager.dispose)

function loadMore() {
  if (access.value.phase === 'ready') {
    void pager.loadMore()
  }
}

function reachBottom() {
  if (page.value.status === 'ready') {
    loadMore()
  }
}

async function openReport(reportId: string) {
  if (opening.value || isChecking() || access.value.phase !== 'ready') {
    return
  }
  opening.value = true
  try {
    await openPage({ path: 'pages/moderation/detail', query: { reportId } })
  }
  catch {
    wx.showToast({ title: '暂无法打开举报详情，请重试', icon: 'none' })
  }
  finally {
    opening.value = false
  }
}

async function back() {
  try {
    await goBack('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}

async function returnToCommunity() {
  try {
    await selectTab('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme moderation-list">
    <AppHeader title="举报处理" :layout="layout" show-back @back="back" />

    <scroll-view class="moderation-list__scroll" scroll-y @scrolltolower="reachBottom">
      <ModerationGate v-if="access.phase !== 'ready'" :state="access" @retry="reload" @community="returnToCommunity" />
      <view v-else class="moderation-list__content" :style="{ paddingBottom: `${layout.bottomInset + 24}px` }">
        <ModerationStatus v-if="page.status === 'loading' || page.status === 'refreshing'" title="正在加载举报…" />
        <ModerationStatus v-else-if="page.status === 'first-error'" title="举报加载失败" :description="pageError" action="重试" @action="reload" />
        <template v-else>
          <ModerationStatus
            v-if="!page.items.length && !page.hasMore"
            icon="flag"
            title="暂无待处理举报"
            description="有新举报时会显示在这里。"
            class="moderation-list__empty"
          />
          <view v-for="group in groups" :key="group.state" class="moderation-list__group">
            <text class="moderation-list__heading">{{ group.title }}</text>
            <button
              v-for="item in group.items"
              :key="item.reportId"
              class="moderation-row"
              hover-class="moderation-row--pressed"
              @tap="openReport(item.reportId)"
            >
              <text class="moderation-row__status" :class="{ 'moderation-row__status--processed': item.state === 'processed' }">
                {{ reportStatusLabel(item) }}
              </text>
              <text class="moderation-row__title">{{ item.preview || (item.targetType === 'post' ? '帖子' : '回复') }}</text>
              <view class="moderation-row__meta">
                <text>举报理由 · {{ reportReasonLabel(item.reason) }}</text>
                <text>{{ formatCommunityTime(item.reportedAtMs) }}</text>
              </view>
            </button>
          </view>
          <ModerationStatus v-if="page.status === 'more-error'" title="更多举报加载失败" :description="pageError" action="重试" @action="loadMore" />
          <text v-else-if="page.status === 'loading-more'" class="moderation-list__loading" aria-live="polite">正在加载更多举报…</text>
          <button v-else-if="page.hasMore" class="moderation-list__more" @tap="loadMore">加载更多</button>
        </template>
      </view>
    </scroll-view>

    <IdentityLogin :prompt="login" @login="confirmLogin" @cancel="cancelLogin" />
  </view>
</template>

<style scoped>
.moderation-list {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.moderation-list__scroll {
  flex: 1 1 0;
  min-height: 0;
}

.moderation-list__content {
  padding: 12px 20px 24px;
}

.moderation-list__empty {
  display: block;
  margin-top: 94px;
}

.moderation-list__group + .moderation-list__group {
  margin-top: 18px;
}

.moderation-list__heading {
  display: block;
  padding-bottom: 16px;
  font-size: 14px;
  color: var(--ps-color-muted);
}

.moderation-row {
  display: flex;
  flex-direction: column;
  gap: 13px;
  align-items: flex-start;
  width: 100%;
  padding: 20px 14px 15px;
  margin: 0;
  font-weight: 400;
  line-height: 1.5;
  color: var(--ps-color-text);
  text-align: left;
  background: transparent;
  border: 0;
  border-bottom: 1px solid var(--ps-color-line);
  border-radius: 0;
}

.moderation-row--pressed {
  background: var(--ps-color-panel);
}

.moderation-row::after,
.moderation-list__more::after {
  border: 0;
}

.moderation-row__status {
  padding: 4px 15px;
  font-size: 12px;
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-radius: 18px;
}

.moderation-row__status--processed {
  color: var(--ps-color-positive);
  background: var(--ps-color-positive-soft);
}

.moderation-row__title {
  font-size: 17px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.moderation-row__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 20px;
  font-size: 13px;
  color: var(--ps-color-muted);
}

.moderation-list__more,
.moderation-list__loading {
  display: block;
  width: 100%;
  min-height: 44px;
  margin: 14px 0 0;
  font-size: 14px;
  line-height: 44px;
  color: var(--ps-color-accent);
  text-align: center;
}

.moderation-list__more {
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}
</style>
