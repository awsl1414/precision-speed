<script setup lang="ts">
import type { CommunityCategory, PostSummary } from '../../features/community/index'
import type { CommunityPageState } from '../../features/community/pager'
import { computed, onLoad, onResize, onShow, onUnload, ref, watch } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { communitySources } from '../../features/community-author/sources'
import CommunityPostCard from '../../features/community-hashtags/CommunityPostCard.vue'
import { openCommunityTopic } from '../../features/community-hashtags/public-runtime'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { createCommunityPager } from '../../features/community/pager'
import { useRemovedPublicPosts } from '../../features/community/remove-public-post'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { useCommunityLoginPrompt } from '../../features/identity/use-community-login-prompt.ts'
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
const coverRevision = ref(0)
const errorDescription = ref('')
const canOpenMine = ref(false)
const openingMine = ref(false)
const viewer = bindCommunityOwnership(communitySources.identity, (token) => {
  canOpenMine.value = token !== undefined
})
// 「发帖」经 `gate.guardOperation` 弹登录提示，提示落在身份面。列表页不订阅就收不到任何信号，
// 用户看到的是「点了没反应」，而那条提示会滞留到下一个订阅身份面的页面才画出来。
const { prompt, login, cancelLogin, dispose: disposeLoginPrompt } = useCommunityLoginPrompt(communitySources.identity)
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
const removed = useRemovedPublicPosts()
const visiblePosts = computed(() => feed.value.items.filter(post => !removed.value.has(post.postId)))
const postGroups = computed(() => adEnabled
  ? [
      { key: 'before-ad', posts: visiblePosts.value.slice(0, adAfter), followedByAd: true },
      { key: 'after-ad', posts: visiblePosts.value.slice(adAfter), followedByAd: false },
    ]
  : [{ key: 'posts', posts: visiblePosts.value, followedByAd: false }])
const adContentReady = computed(() => feed.value.status !== 'loading' && feed.value.status !== 'refreshing' && feed.value.status !== 'first-error')

const pager = createCommunityPager(
  cursor => communitySources.reads.list({ category: selected.value === 'all' ? undefined : selected.value, cursor }),
  item => item.postId,
  (state) => {
    if (state.status === 'loading' || state.status === 'refreshing') {
      coverRevision.value++
    }
    feed.value = state
    errorDescription.value = '请稍后重试。'
  },
)

onLoad(() => {
  // 游客可浏览社区是已定产品行为；冷启动快照是 `unavailable`，公开读会被拒。
  // 只在打开列表页时按无会话游客提升一次，不放到应用启动，也不在读取失败后重试。
  communitySources.confirmGuestRead()
  void pager.reset()
})
onShow(() => {
  layout.value = readWindowLayout()
  syncTabBar(!!prompt.value)
  viewer.refresh()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(pager.dispose)
onUnload(viewer.dispose)
onUnload(disposeLoginPrompt)
// 登录提示是一层覆盖，原生底栏不随它显隐：提示出现/消失由 `syncTabBar` 的 `covered` 控制，
// 与详情页同一手法。卸载后订阅已解除，页面不再写底栏数据。
watch(prompt, () => {
  syncTabBar(!!prompt.value)
})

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
    await runOperation(() => openPage({ path: 'community/pages/detail', query: { postId } }))
  }
  catch {
    wx.showToast({ title: '暂无法打开帖子，请重试', icon: 'none' })
  }
}

async function openTopic(topicId: string) {
  try {
    await runOperation(() => openCommunityTopic(topicId))
  }
  catch {
    wx.showToast({ title: '暂无法打开话题，请重试', icon: 'none' })
  }
}

async function compose() {
  // 发帖是需要登录的动作：入口先过统一拦截，登录成功后继续打开原页面。
  const access = await communitySources.gate.guardOperation('community.publishPost')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      wx.showToast({ title: access.message, icon: 'none' })
    }
    return
  }
  try {
    await runOperation(() => openPage({ path: 'community/pages/compose' }))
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
    await runOperation(() => openPage({ path: 'community/pages/mine' }))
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
      enhanced
      :show-scrollbar="false"
      refresher-enabled
      :refresher-triggered="feed.status === 'refreshing'"
      :scroll-into-view="scrollAnchor"
      :bindscroll="scrollEvent"
      @refresherrefresh="refresh"
      @scrolltolower="reachBottom"
    >
      <view :id="scrollAnchor" class="community-page__content community-list">
        <view v-if="feed.status === 'loading'" class="community-skeleton" aria-role="status" aria-label="正在加载帖子">
          <view v-for="item in 3" :key="item" class="community-skeleton__card" aria-hidden="true">
            <view class="community-skeleton__category" />
            <view class="community-skeleton__title" />
            <view class="community-skeleton__text" />
          </view>
        </view>
        <view v-else-if="feed.status === 'first-error' && feed.items.length === 0" class="community-list__state">
          <CommunityStatus
            panel
            icon="error"
            title="暂时无法加载帖子"
            :description="errorDescription"
            action="重新加载"
            @action="refresh"
          />
        </view>
        <view v-else-if="feed.status === 'ready' && visiblePosts.length === 0 && !feed.hasMore" class="community-list__state">
          <CommunityStatus
            panel
            icon="discussion"
            title="还没有相关讨论"
            description="分享一次网络体验或你的宽带套餐。"
            action="发布帖子"
            @action="compose"
          />
        </view>

        <template v-for="group in postGroups" :key="group.key">
          <CommunityPostCard
            v-for="post in group.posts"
            :key="post.postId"
            :post="post"
            :cover-revision="coverRevision"
            :pause-cover="feed.status === 'refreshing' || feed.status === 'first-error'"
            @open="openPost"
            @topic="openTopic"
          />
          <InlineAd
            v-if="group.followedByAd"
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
    <IdentityLogin :prompt="prompt" @login="login" @cancel="cancelLogin" />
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
  padding: 12px 2px;
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--ps-color-muted);
  white-space: normal;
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
  flex: none;
  width: 81px;
  min-width: 0;
  max-width: 29%;
  padding-right: 8px;
  padding-left: 8px;
  margin-left: 6px;
}

.community-list {
  padding-bottom: 12px;
}

.community-list__state {
  margin-top: 46px;
}

.community-skeleton {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-top: 10px;
}

.community-skeleton__card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 13px 13px 24px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.community-skeleton__category,
.community-skeleton__text {
  background: var(--ps-color-panel);
}

.community-skeleton__category {
  width: 22%;
  height: 19px;
  margin-bottom: 2px;
  border-radius: 9px;
}

.community-skeleton__title {
  width: 64%;
  height: 23px;
  background: var(--ps-color-line);
  border-radius: 8px;
}

.community-skeleton__text {
  width: 100%;
  height: 37px;
  border-radius: 10px;
}
</style>
