<script setup lang="ts">
import type { AuthorPostDetail, AuthorPostSummary } from '../../features/community-author/contracts.ts'
import type { CommunityPageState } from '../../features/community/pager'
import type { ContractIssue } from '../../platform/hub/contract.ts'
import { computed, onHide, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import AuthorDeleteAction from '../../features/community-author/AuthorDeleteAction.vue'
import { describeAuthorReadError } from '../../features/community-author/client'
import { authorStateLabels } from '../../features/community-author/contracts'
import { authorAccount, authorDrafts, canContinueAuthorPost } from '../../features/community-author/draft'
import { communitySources } from '../../features/community-author/sources'
import CommunityPostCover from '../../features/community-media/CommunityPostCover.vue'
import CommunityPostImages from '../../features/community-media/CommunityPostImages.vue'
import { useCommunityImageGroup } from '../../features/community-media/read-runtime'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels, CommunityReadError, formatCommunityTime } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { createCommunityPager } from '../../features/community/pager'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { useCommunityLoginPrompt } from '../../features/identity/use-community-login-prompt.ts'
import { formatLatency, formatSpeed } from '../../features/speed-units/index'
import { goBack, openPage, selectTab } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '我的发帖', disableScroll: true })

const { identity } = communitySources
// 发帖入口经 gate 弹登录提示，提示落在身份面，页面必须订阅才能上屏。
const { prompt, login, cancelLogin, dispose: disposeLoginPrompt } = useCommunityLoginPrompt(identity)
const images = useCommunityImageGroup()
const { tiles } = images
const layout = ref(readWindowLayout())
const target = ref('')
const view = ref<'loading' | 'ready' | 'login' | 'missing' | 'error'>('loading')
const detail = ref<AuthorPostDetail>()
const feed = ref<CommunityPageState<AuthorPostSummary>>({ items: [], status: 'loading', hasMore: false })
const feedback = ref('')
const mayContinue = ref(false)
const content = computed(() => detail.value?.state === 'takenDown' ? undefined : detail.value)
const issues = computed(() => content.value?.state === 'rejected' || content.value?.state === 'reviewUnavailable'
  ? content.value.issues
  : [])
const topicNames = computed(() => content.value?.topics.flatMap(topic => 'name' in topic ? [topic.name] : []) ?? [])

let token: string | undefined
let version = 0
let visible = false
let pager: ReturnType<typeof createCommunityPager<AuthorPostSummary>> | undefined

function clear() {
  version++
  images.leave()
  token = undefined
  pager?.dispose()
  pager = undefined
  feed.value = { items: [], status: 'loading', hasMore: false }
  detail.value = undefined
  mayContinue.value = false
  feedback.value = ''
}

const viewer = bindCommunityOwnership(identity, (current) => {
  if (token && current !== token) {
    clear()
    view.value = 'login'
  }
})

async function load() {
  clear()
  const request = version
  view.value = 'loading'
  const session = await identity.refreshSession()
  if (!visible || request !== version) {
    return
  }
  if (session.status === 'failed') {
    feedback.value = '暂时无法核验微信账号，请稍后重试。'
    view.value = 'error'
    return
  }
  const credential = identity.currentCredential()
  if (!credential) {
    view.value = 'login'
    return
  }
  const sessionToken = token = credential.sessionToken
  const isCurrent = () => visible && request === version && viewer.matches(sessionToken)
  const postId = target.value
  if (postId) {
    try {
      const post = await communitySources.author.myPost(postId, sessionToken)
      if (isCurrent()) {
        detail.value = post
        // 待审、驳回与审核不可用版按该版自己的有序 `imageIds` 取图；下架版不给作者配图。
        if (post.state !== 'takenDown' && post.imageIds.length) {
          images.setSource({ postId, revision: post.revision, imageIds: post.imageIds, scope: { view: 'mine', sessionToken } })
        }
        else {
          images.setSource()
        }
        mayContinue.value = canContinueAuthorPost(post, authorDrafts.forPost(authorAccount(identity), postId, post.revision, sessionToken))
        view.value = 'ready'
      }
    }
    catch (error) {
      if (isCurrent()) {
        feedback.value = describeAuthorReadError(error)
        view.value = error instanceof CommunityReadError && error.code === 'NOT_FOUND' ? 'missing' : 'error'
      }
    }
    return
  }
  pager = createCommunityPager(
    cursor => communitySources.author.mine({ cursor }, sessionToken),
    post => post.postId,
    (state, error) => {
      if (isCurrent()) {
        feed.value = state
        feedback.value = error ? describeAuthorReadError(error) : ''
        view.value = state.status === 'first-error' ? 'error' : 'ready'
      }
    },
  )
  await pager.reset()
}

onLoad((options) => {
  target.value = options?.postId ?? ''
})
onShow(() => {
  visible = true
  layout.value = readWindowLayout()
  if (images.show()) {
    viewer.refresh()
  }
  else {
    void load()
  }
})
onResize(() => {
  layout.value = readWindowLayout()
})
onHide(() => {
  visible = false
  if (!images.hide()) {
    clear()
    view.value = 'loading'
  }
})
onUnload(() => {
  visible = false
  clear()
  viewer.dispose()
  disposeLoginPrompt()
})

function more() {
  void pager?.loadMore()
}

function issueLabel(issue: ContractIssue) {
  if (issue.field === 'imageIds' || issue.field === 'topics') {
    return `第 ${(issue.index ?? 0) + 1} ${issue.field === 'imageIds' ? '张图片' : '个话题'}`
  }
  return issue.field === 'title' ? '标题' : '正文'
}

async function navigate(path: 'community/pages/mine' | 'community/pages/detail' | 'community/pages/compose', query?: Record<string, string>) {
  images.closePreview()
  try {
    await openPage({ path, query })
  }
  catch {
    wx.showToast({ title: '暂时无法打开页面，请重试', icon: 'none' })
  }
}

function openPost(postId: string) {
  if (viewer.matches(token)) {
    void navigate('community/pages/mine', { postId })
  }
}

function openPublic() {
  if (viewer.matches(token) && detail.value?.state === 'published') {
    void navigate('community/pages/detail', { postId: detail.value.postId })
  }
}

function continueDraft() {
  if (viewer.matches(token) && detail.value && mayContinue.value) {
    const { postId, revision, state } = detail.value
    void navigate('community/pages/compose', {
      postId,
      revision: String(revision),
      ...(state === 'reviewUnavailable' ? { retry: '1' } : {}),
    })
  }
}

async function compose() {
  // 发帖需要登录：会话在页面停留期间过期时，入口会先弹登录，成功后继续打开发帖页。
  const access = await communitySources.gate.guardOperation('community.publishPost')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      // 列表视图不渲染 `feedback`，这里必须用能被看到的提示，不能设了不显示。
      wx.showToast({ title: access.message, icon: 'none' })
    }
    return
  }
  await navigate('community/pages/compose')
}

function postRemoved() {
  target.value = ''
  void load()
}

async function back() {
  images.closePreview()
  try {
    await goBack('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}

async function returnToCommunity() {
  images.closePreview()
  try {
    await selectTab('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme community-page" :style="{ paddingBottom: `${layout.bottomInset}px` }">
    <AppHeader :title="target ? '发帖详情' : '我的发帖'" :layout="layout" show-back @back="back">
      <template #actions>
        <button v-if="target && view === 'ready'" class="community-more author-list-link" @tap="navigate('community/pages/mine')">
          我的发帖
        </button>
      </template>
    </AppHeader>

    <scroll-view class="community-page__scroll" scroll-y @scrolltolower="more">
      <view class="community-page__content author-content">
        <CommunityStatus v-if="view === 'loading' || (view === 'ready' && !target && feed.status === 'loading')" title="正在加载…" />
        <CommunityStatus v-else-if="view === 'login'" title="请登录后查看我的发帖" action="重试" @action="load" />
        <CommunityStatus v-else-if="view === 'missing'" :title="feedback" />
        <CommunityStatus v-else-if="view === 'error'" title="暂时无法加载" :description="feedback" action="重试" @action="load" />

        <view v-else-if="detail?.state === 'takenDown'" class="author-unavailable">
          <CommunityStatus
            panel
            icon="error"
            title="你的帖子已下架"
            description="这条内容已从社区移除。"
            action="返回社区"
            @action="returnToCommunity"
          />
        </view>
        <view v-else-if="detail" class="author-card author-detail">
          <text class="community-author-state" :data-state="detail.state">{{ authorStateLabels[detail.state] }}</text>
          <text class="author-title">{{ detail.title }}</text>
          <text class="author-meta">提交于 {{ formatCommunityTime(detail.submittedAtMs) }}</text>
          <template v-if="content">
            <text class="author-meta">{{ categoryLabels[content.category] }}</text>
            <text v-if="content.state === 'published'" class="author-meta">发布于 {{ formatCommunityTime(content.publishedAtMs) }}</text>
            <text class="author-body">{{ content.body }}</text>
            <text v-if="topicNames.length" class="author-meta">{{ topicNames.join(' · ') }}</text>
            <text v-if="content.imageCount" class="author-meta">{{ content.imageCount }} 张图片</text>
            <CommunityPostImages v-if="tiles.length" :tiles="tiles" @open="images.open" @render-error="images.failedToRender" />
            <view v-if="content.attachment" class="author-attachment">
              <text>用户分享的测速记录</text>
              <text class="author-meta">
                下载 {{ formatSpeed(content.attachment.downloadBps / 1000000) }} · 上传 {{ formatSpeed(content.attachment.uploadBps / 1000000) }} · 延迟 {{ formatLatency(content.attachment.latencyMs) }}
              </text>
            </view>
            <view v-if="issues.length" class="author-issues">
              <text>{{ detail.state === 'rejected' ? '未通过的内容' : '暂无法审核的内容' }}</text>
              <text v-for="(issue, index) in issues" :key="index" class="author-meta">{{ issueLabel(issue) }}</text>
            </view>
            <button v-if="content.state === 'published'" class="community-primary author-action" @tap="openPublic">
              查看公开帖子
            </button>
            <button v-if="mayContinue" class="community-primary author-action" @tap="continueDraft">
              {{ detail.state === 'rejected' ? '修改草稿' : '重试审核' }}
            </button>
            <text v-else-if="detail.state === 'rejected' || detail.state === 'reviewUnavailable'" class="author-meta author-action">
              暂时无法恢复原草稿，请稍后重试。
            </text>
            <AuthorDeleteAction
              :post="detail"
              :top-inset="layout.statusBarHeight + layout.navigationBarHeight"
              :bottom-inset="layout.bottomInset"
              @removed="postRemoved"
            />
          </template>
        </view>

        <template v-else-if="!target">
          <CommunityStatus
            v-if="feed.status === 'ready' && feed.items.length === 0 && !feed.hasMore"
            title="还没有发帖"
            action="去发帖"
            @action="compose"
          />
          <view
            v-for="item in feed.items"
            :key="item.postId"
            class="author-card author-row-layout"
          >
            <button class="author-row" @tap="openPost(item.postId)">
              <text class="community-author-state" :data-state="item.state">{{ authorStateLabels[item.state] }}</text>
              <text class="author-title">{{ item.title }}</text>
              <text class="author-meta">
                {{ formatCommunityTime(item.submittedAtMs) }}<text v-if="item.state !== 'takenDown' && item.imageCount"> · {{ item.imageCount }} 张图片</text>
              </text>
            </button>
            <CommunityPostCover
              v-if="item.state !== 'takenDown' && item.imageCount"
              :post-id="item.postId"
              :image-id="item.coverImageId"
              :revision="item.revision"
              :count="item.imageCount"
              mine
              @open="openPost"
            />
          </view>
          <CommunityStatus v-if="feed.status === 'loading-more'" title="正在加载更多…" />
          <CommunityStatus v-else-if="feed.status === 'more-error'" title="暂时无法加载更多" :description="feedback" action="重试" @action="more" />
          <button v-else-if="feed.hasMore" class="community-more" @tap="more">
            加载更多
          </button>
        </template>
      </view>
    </scroll-view>
    <IdentityLogin :prompt="prompt" @login="login" @cancel="cancelLogin" />
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.author-content {
  padding-top: 16px;
  padding-bottom: 24px;
}

.author-unavailable {
  margin-top: min(12vh, 102px);
}

.author-card {
  box-sizing: border-box;
  display: block;
  padding: 14px 13px;
  margin: 0 0 14px;
  color: var(--ps-color-text);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.author-row-layout {
  display: flex;
  gap: 12px;
  align-items: center;
}

.author-row {
  flex: 1;
  width: 0;
  min-width: 0;
  padding: 0;
  margin: 0;
  color: var(--ps-color-text);
  text-align: left;
  white-space: normal;
  background: transparent;
}

.author-row::after {
  border: 0;
}

.author-title,
.author-meta,
.author-body {
  display: block;
  overflow-wrap: anywhere;
}

.author-title {
  margin: 9px 0 4px;
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.author-meta {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.author-body {
  margin: 16px 0;
  font-size: 15px;
  line-height: 24px;
  white-space: pre-wrap;
}

.author-attachment,
.author-issues {
  padding: 12px;
  margin-top: 12px;
  font-size: 14px;
  line-height: 22px;
  background: var(--ps-color-panel);
  border-radius: 8px;
}

.author-action {
  margin-top: 16px;
}

.author-list-link {
  padding-right: 8px;
  padding-left: 8px;
  margin: 0;
}
</style>
