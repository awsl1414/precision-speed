<script setup lang="ts">
import type { PostDetail, ReplyItem } from '../../features/community/index'
import type { CommunityPageState } from '../../features/community/pager'
import { onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels, describeReadError, formatCommunityTime, isMissingPost } from '../../features/community/index'
import { createCommunityPager } from '../../features/community/pager'
import { community } from '../../features/community/runtime'
import { goBack, selectTab, tabPaths } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '帖子详情', disableScroll: true })

const layout = ref(readWindowLayout())
const post = ref<PostDetail | null>(null)
const postStatus = ref<'loading' | 'ready' | 'error' | 'missing'>('loading')
const postError = ref('')
const replies = ref<CommunityPageState<ReplyItem>>({ items: [], status: 'loading', hasMore: false })
const replyError = ref('')
let postId = ''
let unloaded = false

function markMissing() {
  post.value = null
  postStatus.value = 'missing'
}

const pager = createCommunityPager(
  cursor => community.replies({ postId, cursor }),
  item => item.replyId,
  (state, error) => {
    if (isMissingPost(error)) {
      markMissing()
      return
    }
    replies.value = state
    replyError.value = describeReadError(error, '请稍后重试。')
  },
)

async function loadPost() {
  if (!postId.trim()) {
    markMissing()
    return
  }
  postStatus.value = 'loading'
  try {
    const detail = await community.post({ postId })
    if (!unloaded) {
      post.value = detail
      postStatus.value = 'ready'
      void pager.reset()
    }
  }
  catch (error) {
    if (unloaded) {
      return
    }
    if (isMissingPost(error)) {
      markMissing()
    }
    else {
      postError.value = describeReadError(error, '请稍后重试。')
      postStatus.value = 'error'
    }
  }
}

onLoad((options) => {
  postId = options?.postId ?? ''
  void loadPost()
})
onShow(() => {
  layout.value = readWindowLayout()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(() => {
  unloaded = true
  pager.dispose()
})

function retryReplies() {
  void pager.refresh()
}

function retryPost() {
  if (postStatus.value === 'error') {
    void loadPost()
  }
}

function loadMore() {
  void pager.loadMore()
}

function reachBottom() {
  if (post.value && replies.value.status === 'ready') {
    loadMore()
  }
}

async function back() {
  try {
    const pages = getCurrentPages()
    if (postStatus.value === 'missing' && pages[pages.length - 2]?.route !== tabPaths.community) {
      await selectTab('community')
    }
    else {
      await goBack('community')
    }
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme community-page">
    <AppHeader title="帖子详情" :layout="layout" show-back @back="back" />

    <scroll-view class="community-page__scroll" scroll-y @scrolltolower="reachBottom">
      <view
        class="community-page__content community-detail"
        :style="{ paddingBottom: `${layout.bottomInset + (post ? 110 : 24)}px` }"
      >
        <CommunityStatus v-if="postStatus === 'loading'" title="正在加载帖子…" />
        <CommunityStatus
          v-else-if="postStatus === 'missing'"
          title="帖子已不可用"
          description="这篇帖子可能已被删除或下架。"
          action="返回社区"
          @action="back"
        />
        <CommunityStatus
          v-else-if="postStatus === 'error'"
          title="暂时无法加载帖子"
          :description="postError"
          action="重试"
          @action="retryPost"
        />
        <view v-else-if="post">
          <view class="community-detail__heading">
            <text class="community-detail__category">{{ categoryLabels[post.category] }}</text>
            <text class="community-detail__title">{{ post.title }}</text>
            <text class="community-detail__meta">{{ post.nickname }} · {{ formatCommunityTime(post.publishedAtMs) }}</text>
          </view>
          <text class="community-detail__body">{{ post.body }}</text>

          <text class="community-detail__reply-count">回复 · {{ post.replyCount }}</text>
          <CommunityStatus
            v-if="replies.status === 'loading' || replies.status === 'refreshing'"
            title="正在加载回复…"
          />
          <CommunityStatus
            v-else-if="replies.status === 'ready' && replies.items.length === 0 && !replies.hasMore"
            title="暂无回复"
          />
          <view v-for="reply in replies.items" :key="reply.replyId" class="community-reply">
            <text class="community-detail__meta">{{ reply.nickname }} · {{ formatCommunityTime(reply.publishedAtMs) }}</text>
            <text class="community-detail__body community-reply__body">{{ reply.body }}</text>
          </view>

          <CommunityStatus
            v-if="replies.status === 'first-error'"
            title="暂时无法加载回复"
            :description="replyError"
            action="重试"
            @action="retryReplies"
          />
          <CommunityStatus
            v-else-if="replies.status === 'more-error'"
            title="暂时无法加载更多回复"
            :description="replyError"
            action="重试"
            @action="loadMore"
          />
          <CommunityStatus v-else-if="replies.status === 'loading-more'" title="正在加载更多回复…" />
          <button v-else-if="replies.hasMore" class="community-more" @tap="loadMore">
            加载更多回复
          </button>
        </view>
      </view>
    </scroll-view>

    <BottomActionBar v-if="post" fixed :bottom-inset="layout.bottomInset">
      <button class="community-primary community-write-reply" disabled>
        写回复（暂未开放）
      </button>
    </BottomActionBar>
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.community-detail {
  padding-top: 22px;
}

.community-detail__heading {
  padding-bottom: 19px;
  border-bottom: 1px solid var(--ps-color-line);
}

.community-detail__category,
.community-detail__title,
.community-detail__meta,
.community-detail__body,
.community-detail__reply-count {
  display: block;
  overflow-wrap: anywhere;
}

.community-detail__category,
.community-detail__meta {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-detail__title {
  margin: 11px 0 17px;
  font-size: 26px;
  font-weight: 700;
  line-height: 36px;
}

.community-detail__body {
  margin-top: 15px;
  font-size: 14px;
  line-height: 24px;
  white-space: pre-wrap;
}

.community-detail__reply-count {
  padding: 18px 0 0;
  margin-top: 20px;
  font-size: 17px;
  font-weight: 700;
  line-height: 24px;
  border-top: 1px solid var(--ps-color-line);
}

.community-reply {
  padding: 12px 0 15px;
  border-bottom: 1px solid var(--ps-color-line);
}

.community-reply__body {
  margin-top: 4px;
}

button.community-write-reply[disabled] {
  width: 100%;
  min-height: 49px;
  color: var(--ps-color-muted);
  background: var(--ps-color-accent-soft);
}
</style>
