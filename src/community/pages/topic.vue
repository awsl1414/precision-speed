<script setup lang="ts">
import type { TopicFeedFilter, TopicFeedState } from '../../features/community-hashtags/topic-feed'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { communitySources } from '../../features/community-author/sources'
import HubTopicPostCard from '../../features/community-hashtags/HubTopicPostCard.vue'
import { communityTopicFeed, openCommunityTopic, openTopicCompose, topicComposeUnavailable } from '../../features/community-hashtags/public-runtime'
import { createTopicFeed, filterTopicPosts } from '../../features/community-hashtags/topic-feed'
import { topicIdFromRoute } from '../../features/community-hashtags/topic-routing'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels } from '../../features/community/index'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { useCommunityLoginPrompt } from '../../features/identity/use-community-login-prompt.ts'
import { goBack } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '话题详情', disableScroll: true })

const filters: { key: TopicFeedFilter, label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'networkExperience', label: categoryLabels.networkExperience },
  { key: 'broadbandPlan', label: categoryLabels.broadbandPlan },
]

const layout = ref(readWindowLayout())
const selected = ref<TopicFeedFilter>('all')
// 发帖入口经 gate 弹登录提示，提示落在身份面，页面必须订阅才能上屏。
const { prompt, login, cancelLogin, dispose: disposeLoginPrompt } = useCommunityLoginPrompt(communitySources.identity)
const feed = ref<TopicFeedState>({ status: 'loading', topic: null, items: [], hasMore: false })
const errorDescription = ref('')
const composing = ref(false)
const visiblePosts = computed(() => filterTopicPosts(feed.value.items, selected.value))
const title = computed(() => feed.value.topic ? `#${feed.value.topic.name}` : '话题')
const countLabel = computed(() => feed.value.topic && feed.value.status !== 'first-error'
  ? `${feed.value.topic.publicPostCount} 篇公开帖子`
  : '暂时无法获取帖子数')
const hasPublicPosts = computed(() => (feed.value.topic?.publicPostCount ?? 0) > 0)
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
} = useInlineAdPlacement('topic', '.community-page__scroll', () => [feed.value, visiblePosts.value])
const { count: adAfter } = getAdvertisingPlacement('topic')
const entries = computed(() => withInlineAdAnchor(visiblePosts.value, post => post.postId, adEnabled ? adAfter : undefined))
const adContentReady = computed(() => !!feed.value.topic
  && (feed.value.status === 'ready' || feed.value.status === 'loading-more' || feed.value.status === 'more-error'))

const pager = createTopicFeed(communityTopicFeed, (state, code) => {
  feed.value = state
  errorDescription.value = code === 'AUTH_REQUIRED' || code === 'SESSION_CHANGED'
    ? '当前会话已变化，请重新加载这个话题。'
    : '你可以重新加载这个话题。'
})

onLoad((options) => {
  void pager.open(topicIdFromRoute(options))
})
onShow(() => {
  layout.value = readWindowLayout()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(() => {
  disposeLoginPrompt()
  pager.dispose()
})

function selectFilter(filter: TopicFeedFilter) {
  selected.value = filter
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

async function compose() {
  const topic = feed.value.topic
  if (!topic || composing.value) {
    return
  }
  // 发帖需要登录：入口先过统一拦截，登录成功后继续打开带预填话题的发帖页。
  const access = await communitySources.gate.guardOperation('community.publishPost')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      wx.showToast({ title: access.message, icon: 'none' })
    }
    return
  }
  composing.value = true
  try {
    await runOperation(() => openTopicCompose(topic.topicId))
  }
  catch (error) {
    const unavailable = error instanceof Error && error.message === topicComposeUnavailable
    wx.showToast({ title: unavailable ? topicComposeUnavailable : '暂无法打开发帖页，请重试', icon: 'none' })
  }
  finally {
    composing.value = false
  }
}

const postDetailUnavailable = '帖子详情暂不可用。'

// Hub 帖子 ID 与旧详情页的云查询标识不同域；直接转发只会显示误导性的读取失败。
async function openPost(postId: string) {
  if (!visiblePosts.value.some(post => post.postId === postId)) {
    return
  }
  wx.showToast({ title: postDetailUnavailable, icon: 'none' })
}

async function openTopic(topicId: string) {
  if (topicId === feed.value.topic?.topicId || !visiblePosts.value.some(post => post.topics.some(topic => topic.topicId === topicId))) {
    return
  }
  try {
    await runOperation(() => openCommunityTopic(topicId))
  }
  catch {
    wx.showToast({ title: '暂无法打开话题，请重试', icon: 'none' })
  }
}

async function back() {
  try {
    await runOperation(() => goBack('community'))
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme community-page" :style="{ paddingBottom: `${layout.bottomInset}px` }">
    <AppHeader title="话题详情" :layout="layout" show-back @back="back" />
    <scroll-view
      class="community-page__scroll"
      scroll-y
      :enhanced="adEnabled"
      :refresher-enabled="feed.status !== 'missing'"
      :refresher-triggered="feed.status === 'refreshing'"
      :bindscroll="scrollEvent"
      @refresherrefresh="refresh"
      @scrolltolower="reachBottom"
    >
      <view class="community-page__content topic-content">
        <view v-if="feed.topic || feed.status === 'first-error'" class="topic-overview">
          <text class="topic-overview__title">{{ title }}</text>
          <view class="topic-overview__footer">
            <text class="topic-overview__count">{{ countLabel }}</text>
            <button v-if="feed.topic" class="community-primary topic-overview__compose" :disabled="composing" @tap="compose">
              发帖
            </button>
          </view>
        </view>

        <view
          v-if="hasPublicPosts"
          class="topic-filters"
          aria-label="帖子分类"
        >
          <button
            v-for="filter in filters"
            :key="filter.key"
            class="topic-filter"
            :class="{ 'topic-filter--selected': selected === filter.key }"
            :aria-pressed="selected === filter.key"
            @tap="selectFilter(filter.key)"
          >
            {{ filter.label }}
          </button>
        </view>

        <view v-if="feed.status === 'missing'" class="topic-status">
          <CommunityStatus panel title="话题已不可用" action="返回社区" @action="back" />
        </view>
        <view v-else-if="!feed.topic && feed.status !== 'first-error'" class="topic-status">
          <CommunityStatus title="正在加载话题…" />
        </view>
        <view v-else-if="feed.status === 'ready' && !visiblePosts.length && !feed.hasMore" class="topic-status">
          <CommunityStatus
            v-if="hasPublicPosts && selected !== 'all'"
            panel
            title="该分类暂无公开帖子"
            action="查看全部"
            @action="selectFilter('all')"
          />
          <CommunityStatus v-else-if="hasPublicPosts" panel title="当前没有可显示的帖子" action="重新加载" @action="refresh" />
          <CommunityStatus
            v-else
            panel
            title="暂无公开帖子"
            description="发一篇帖子，开启这个话题的讨论。"
            action="发第一篇"
            @action="compose"
          />
        </view>

        <template v-for="{ key, item: post } in entries" :key="key">
          <HubTopicPostCard
            v-if="post"
            :post="post"
            @open="openPost"
            @topic="openTopic"
          />
          <InlineAd
            v-else
            page="topic"
            :ad-unit-ids="adUnitIds"
            :content-ready="adContentReady"
            :valid-item-count="visiblePosts.length"
            :operation-active="operationActive || composing"
            :speed-test-active="speedTestActive"
            :viewport="viewport"
            :layout-revision="layoutRevision"
            :scroll-selector="scrollSelector"
            @layoutchange="restoreScroll"
          />
        </template>

        <view v-if="feed.status === 'first-error'" class="topic-status">
          <CommunityStatus
            panel
            :title="feed.items.length > 0 ? '刷新失败' : '暂时无法加载帖子'"
            :description="errorDescription"
            action="重新加载"
            @action="refresh"
          />
        </view>
        <CommunityStatus
          v-else-if="feed.status === 'more-error'"
          title="暂时无法加载更多帖子"
          description="请稍后重试。"
          action="重试"
          @action="loadMore"
        />
        <CommunityStatus v-else-if="feed.status === 'loading-more'" title="正在加载更多帖子…" />
        <button v-else-if="feed.status === 'ready' && feed.hasMore" class="community-more" @tap="loadMore">
          加载更多
        </button>
      </view>
    </scroll-view>
    <IdentityLogin :prompt="prompt" @login="login" @cancel="cancelLogin" />
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.topic-content {
  padding-top: 10px;
  padding-bottom: 24px;
}

.topic-overview {
  padding: 16px;
  background: var(--ps-color-panel);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.topic-overview__title {
  display: block;
  font-size: 26px;
  font-weight: 700;
  line-height: 36px;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
}

.topic-overview__footer {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  margin-top: 12px;
}

.topic-overview__count {
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.topic-overview__compose {
  flex: none;
  min-width: 85px;
  margin-inline: 0;
}

.topic-filters {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}

.topic-filter {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  padding: 4px;
  margin: 0;
  font-size: 13px;
  line-height: 34px;
  color: var(--ps-color-muted);
  background: transparent;
  border-bottom: 1px solid var(--ps-color-line);
  border-radius: 0;
}

.topic-filter::after {
  border: 0;
}

.topic-filter--selected {
  font-weight: 700;
  color: var(--ps-color-accent);
  border-bottom-color: var(--ps-color-accent);
}

.topic-status {
  margin-top: 16px;
}
</style>
