<script setup lang="ts">
import type { TopicFeedFilter, TopicFeedState } from '../../features/community-hashtags/topic-feed'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import CommunityPostCard from '../../features/community-hashtags/CommunityPostCard.vue'
import { openCommunityTopic, openTopicCompose, readCommunityTopicPosts } from '../../features/community-hashtags/public-runtime'
import { createTopicFeed, filterTopicPosts } from '../../features/community-hashtags/topic-feed'
import { topicIdFromRoute } from '../../features/community-hashtags/topic-routing'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels, describeReadError } from '../../features/community/index'
import { useRemovedPublicPosts } from '../../features/community/remove-public-post'
import { goBack, openPage } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '话题详情', disableScroll: true })

const filters: { key: TopicFeedFilter, label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'networkExperience', label: categoryLabels.networkExperience },
  { key: 'broadbandPlan', label: categoryLabels.broadbandPlan },
]

const layout = ref(readWindowLayout())
const selected = ref<TopicFeedFilter>('all')
const feed = ref<TopicFeedState>({ status: 'loading', topic: null, items: [], hasMore: false })
const coverRevision = ref(0)
const errorDescription = ref('')
const composing = ref(false)
const removed = useRemovedPublicPosts()
const visiblePosts = computed(() => filterTopicPosts(feed.value.items, selected.value).filter(post => !removed.value.has(post.postId)))
const title = computed(() => feed.value.topic ? `#${feed.value.topic.name}` : '话题')
const countLabel = computed(() => feed.value.status === 'first-error'
  ? '暂时无法获取帖子数'
  : `${feed.value.topic?.publicPostCount ?? 0} 篇公开帖子`)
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

const pager = createTopicFeed(readCommunityTopicPosts, (state, error) => {
  if (state.status === 'loading' || state.status === 'refreshing') {
    coverRevision.value++
  }
  feed.value = state
  errorDescription.value = describeReadError(error, '你可以重新加载这个话题。')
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
onUnload(pager.dispose)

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
  composing.value = true
  try {
    await runOperation(() => openTopicCompose(topic))
  }
  catch {
    wx.showToast({ title: '暂无法打开发帖页，请重试', icon: 'none' })
  }
  finally {
    composing.value = false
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

async function openTopic(topicId: string) {
  if (topicId === feed.value.topic?.topicId) {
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
          <CommunityStatus title="话题已不可用" action="返回社区" @action="back" />
        </view>
        <view v-else-if="!feed.topic && feed.status !== 'first-error'" class="topic-status">
          <CommunityStatus title="正在加载话题…" />
        </view>
        <view v-else-if="feed.status === 'ready' && !visiblePosts.length && !feed.hasMore" class="topic-status">
          <CommunityStatus
            v-if="hasPublicPosts && selected !== 'all'"
            title="该分类暂无公开帖子"
            action="查看全部"
            @action="selectFilter('all')"
          />
          <CommunityStatus v-else-if="hasPublicPosts" title="当前没有可显示的帖子" action="重新加载" @action="refresh" />
          <CommunityStatus
            v-else
            title="暂无公开帖子"
            description="发一篇帖子，开启这个话题的讨论。"
            action="发第一篇"
            @action="compose"
          />
        </view>

        <template v-for="{ key, item: post } in entries" :key="key">
          <CommunityPostCard
            v-if="post"
            :post="post"
            :cover-revision="coverRevision"
            :pause-cover="feed.status === 'refreshing' || feed.status === 'first-error'"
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
  width: 85px;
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
  padding: 8px 0;
  margin-top: 16px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}
</style>
