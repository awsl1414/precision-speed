<script setup lang="ts">
import type { CommunityCategory, PostSummary } from '../../features/community/index'
import type { CommunityPageState } from '../../features/community/pager'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels, describeReadError, formatCommunityTime } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { createCommunityPager } from '../../features/community/pager'
import { community } from '../../features/community/runtime'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { openPage, syncTabBar } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '社区', disableScroll: true })

type Filter = 'all' | CommunityCategory
const filters: { key: Filter, label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'networkExperience', label: categoryLabels.networkExperience },
  { key: 'broadbandPlan', label: categoryLabels.broadbandPlan },
]

const layout = ref(readWindowLayout())
const selected = ref<Filter>('all')
const feed = ref<CommunityPageState<PostSummary>>({ items: [], status: 'loading', hasMore: false })
const errorDescription = ref('')
const canOpenMine = ref(false)
const openingMine = ref(false)
const viewer = bindCommunityOwnership(cloudRuntime.identity, (token) => {
  canOpenMine.value = token !== undefined
})
const scrollAnchor = computed(() => `community-filter-${selected.value}`)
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
} = useInlineAdPlacement('community', '.community-page__scroll', () => feed.value)

const { count: adAfter } = getAdvertisingPlacement('community')
const postGroups = computed(() => adEnabled
  ? [feed.value.items.slice(0, adAfter), feed.value.items.slice(adAfter)]
  : [feed.value.items])
const adContentReady = computed(() => feed.value.status !== 'loading' && feed.value.status !== 'refreshing' && feed.value.status !== 'first-error')

const pager = createCommunityPager(
  cursor => community.list({ category: selected.value === 'all' ? undefined : selected.value, cursor }),
  item => item.postId,
  (state, error) => {
    feed.value = state
    errorDescription.value = describeReadError(error, '请稍后重试。')
  },
)

onLoad(() => {
  void pager.reset()
})
onShow(() => {
  layout.value = readWindowLayout()
  syncTabBar()
  viewer.refresh()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(pager.dispose)
onUnload(viewer.dispose)

function selectFilter(filter: Filter) {
  if (filter !== selected.value) {
    selected.value = filter
    void pager.reset()
  }
}

function refresh() {
  void pager.refresh()
}

function loadMore() {
  void pager.loadMore()
}

function reachBottom() {
  if (feed.value.status === 'ready') {
    loadMore()
  }
}

async function openPost(postId: string) {
  try {
    await runOperation(() => openPage({ path: 'pages/community/detail', query: { postId } }))
  }
  catch {
    wx.showToast({ title: '暂无法打开帖子，请重试', icon: 'none' })
  }
}

async function compose() {
  try {
    await runOperation(() => openPage({ path: 'pages/community/compose' }))
  }
  catch {
    wx.showToast({ title: '暂无法打开发帖页，请重试', icon: 'none' })
  }
}

async function openMine() {
  if (!viewer.matches(viewer.token()) || openingMine.value) {
    return
  }
  openingMine.value = true
  try {
    await runOperation(() => openPage({ path: 'pages/community/mine' }))
  }
  catch {
    wx.showToast({ title: '暂无法打开我的发帖，请重试', icon: 'none' })
  }
  finally {
    openingMine.value = false
  }
}
</script>

<template>
  <view class="ps-theme community-page" :style="{ paddingBottom: `calc(var(--ps-tab-bar-height) + ${layout.bottomInset}px)` }">
    <AppHeader title="社区" :layout="layout">
      <template #actions>
        <button v-if="canOpenMine" class="community-more community-mine" :disabled="openingMine" @tap="openMine">我的发帖</button>
      </template>
    </AppHeader>
    <view class="community-filters" aria-label="帖子分类">
      <button
        v-for="filter in filters"
        :key="filter.key"
        class="community-filter"
        :class="{ 'community-filter--selected': selected === filter.key }"
        :aria-pressed="selected === filter.key"
        @tap="selectFilter(filter.key)"
      >
        {{ filter.label }}
      </button>
      <button class="community-primary community-compose" @tap="compose">
        发帖
      </button>
    </view>

    <scroll-view
      class="community-page__scroll"
      scroll-y
      :enhanced="adEnabled"
      refresher-enabled
      :refresher-triggered="feed.status === 'refreshing'"
      :scroll-into-view="scrollAnchor"
      :bindscroll="scrollEvent"
      @refresherrefresh="refresh"
      @scrolltolower="reachBottom"
    >
      <view :id="scrollAnchor" class="community-page__content community-list">
        <CommunityStatus v-if="feed.status === 'loading'" title="正在加载帖子…" />
        <CommunityStatus
          v-else-if="feed.status === 'first-error' && feed.items.length === 0"
          title="暂时无法加载帖子"
          :description="errorDescription"
          action="重试"
          @action="refresh"
        />
        <CommunityStatus
          v-else-if="feed.status === 'ready' && feed.items.length === 0 && !feed.hasMore"
          title="暂无帖子"
          description="发帖分享你的网络体验或宽带套餐。"
          action="发帖"
          @action="compose"
        />

        <template v-for="(posts, group) in postGroups" :key="group">
          <button
            v-for="post in posts"
            :key="post.postId"
            class="community-post"
            hover-class="community-post--pressed"
            @tap="openPost(post.postId)"
          >
            <text class="community-post__category">{{ categoryLabels[post.category] }}</text>
            <text class="community-post__title">{{ post.title }}</text>
            <text class="community-post__excerpt">{{ post.excerpt }}</text>
            <view class="community-post__meta">
              <text class="community-post__author">{{ post.nickname }} · {{ formatCommunityTime(post.publishedAtMs) }}</text>
              <text class="community-post__replies">{{ post.replyCount === 0 ? '暂无回复' : `${post.replyCount} 条回复` }}</text>
            </view>
          </button>
          <InlineAd
            v-if="adEnabled && group === 0"
            page="community"
            :ad-unit-ids="adUnitIds"
            :content-ready="adContentReady"
            :valid-item-count="feed.items.length"
            :operation-active="operationActive"
            :speed-test-active="speedTestActive"
            :viewport="viewport"
            :layout-revision="layoutRevision"
            :scroll-selector="scrollSelector"
            @layoutchange="restoreScroll"
          />
        </template>

        <CommunityStatus
          v-if="feed.status === 'first-error' && feed.items.length > 0"
          title="刷新失败"
          :description="errorDescription"
          action="重试刷新"
          @action="refresh"
        />
        <CommunityStatus
          v-else-if="feed.status === 'more-error'"
          title="暂时无法加载更多帖子"
          :description="errorDescription"
          action="重试"
          @action="loadMore"
        />
        <CommunityStatus v-else-if="feed.status === 'loading-more'" title="正在加载更多帖子…" />
        <button v-else-if="feed.hasMore" class="community-more" @tap="loadMore">
          加载更多
        </button>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.community-mine {
  padding-right: 8px;
  padding-left: 8px;
  margin: 0;
}

.community-filters {
  display: flex;
  flex: none;
  gap: 4px;
  align-items: center;
  padding: 20px var(--ps-page-gutter) 10px;
}

.community-filter {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 44px;
  padding: 0;
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 44px;
  color: var(--ps-color-muted);
  background: transparent;
  border-radius: 0;
}

.community-filter:first-child {
  flex: 0.7;
}

.community-filter::after {
  border: 0;
}

.community-filter--selected {
  font-weight: 700;
  color: var(--ps-color-accent);
}

.community-filter--selected::before {
  position: absolute;
  right: 18%;
  bottom: 0;
  left: 18%;
  height: 1px;
  content: '';
  background: var(--ps-color-accent);
}

.community-compose {
  flex: 0 0 23%;
  margin-left: 6px;
}

.community-list {
  padding-bottom: 12px;
}

.community-post {
  box-sizing: border-box;
  display: block;
  width: 100%;
  padding: 22px 0 13px;
  margin: 0;
  font-weight: 400;
  line-height: 22px;
  color: var(--ps-color-text);
  text-align: left;
  background: transparent;
  border-bottom: 1px solid var(--ps-color-line);
  border-radius: 0;
}

.community-post::after {
  border: 0;
}

.community-post--pressed {
  background: var(--ps-color-accent-soft);
}

.community-post__category,
.community-post__title,
.community-post__excerpt {
  display: block;
  overflow-wrap: anywhere;
}

.community-post__category,
.community-post__meta {
  font-size: 12px;
  line-height: 19px;
  color: var(--ps-color-muted);
}

.community-post__title {
  margin-top: 5px;
  font-size: 17px;
  font-weight: 700;
  line-height: 25px;
}

.community-post__excerpt {
  margin-top: 5px;
  font-size: 13px;
  color: var(--ps-color-muted);
}

.community-post__meta {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
  margin-top: 18px;
}

.community-post__author {
  min-width: 0;
  overflow-wrap: anywhere;
}

.community-post__replies {
  flex: none;
}
</style>
