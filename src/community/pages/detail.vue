<script setup lang="ts">
import type { PostDetail, ReplyItem } from '../../features/community/index'
import type { CommunityPageState } from '../../features/community/pager'
import type { ReportTarget } from '../../features/moderation/contracts.ts'
import { computed, onHide, onLoad, onResize, onShow, onUnload, ref, watch } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'
import { getAdvertisingPlacement } from '../../features/advertising/index'
import { withInlineAdAnchor } from '../../features/advertising/ui/inline-ad-list'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { communitySources } from '../../features/community-author/sources'
import CommunityTopicTags from '../../features/community-hashtags/CommunityTopicTags.vue'
import { openCommunityTopic } from '../../features/community-hashtags/public-runtime'
import CommunityPostImages from '../../features/community-media/CommunityPostImages.vue'
import { useCommunityImageGroup } from '../../features/community-media/read-runtime'
import CommunityStatus from '../../features/community/CommunityStatus.vue'
import { categoryLabels, formatCommunityTime, isMissingPost } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { createCommunityPager } from '../../features/community/pager'
import PublicScoreAttachment from '../../features/community/PublicScoreAttachment.vue'
import { removePublicPost, useRemovedPublicPosts } from '../../features/community/remove-public-post'
import { textLimits, validateReplyDraft } from '../../features/community/text-draft'
import { communityCommand } from '../../features/community/write'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { useCommunityLoginPrompt } from '../../features/identity/use-community-login-prompt.ts'
import ReportPrompt from '../../features/moderation/ReportPrompt.vue'
import { goBack, selectTab, syncTabBar, tabPaths } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '帖子详情', disableScroll: true })

type Deletion
  = { kind: 'post', key: string, command: ReturnType<typeof communityCommand<'community.deletePost'>> }
    | { kind: 'reply', key: string, command: ReturnType<typeof communityCommand<'community.deleteReply'>> }

const { identity } = communitySources
// 登录提示是身份面的状态：gate 在 `guardOperation`/`confirm` 里弹的提示都从这里上屏。
const { prompt, login, cancelLogin, dispose: disposeLoginPrompt } = useCommunityLoginPrompt(identity)
const images = useCommunityImageGroup()
const { tiles } = images
const removed = useRemovedPublicPosts()
const layout = ref(readWindowLayout())
const sheetTopInset = computed(() => layout.value.statusBarHeight + layout.value.navigationBarHeight)
const post = ref<PostDetail | null>(null)
const postStatus = ref<'loading' | 'ready' | 'error' | 'missing'>('loading')
const refreshingPost = ref(false)
const postError = ref('')
const replies = ref<CommunityPageState<ReplyItem>>({ items: [], status: 'loading', hasMore: false })
const replyError = ref('')
const ownershipAvailable = ref(false)
const replyOpen = ref(false)
const replyDraft = ref('')
const replyFeedback = ref('')
const replyRetryOriginal = ref(false)
const replyExpired = ref(false)
const replyRejected = ref(false)
const replySendFailed = ref(false)
const deleteKind = ref<Deletion['kind'] | ''>('')
const deleteFeedback = ref('')
const deleteBlocked = ref(false)
const busy = ref(false)
const reportTarget = ref<ReportTarget | null>(null)
const contentActionTarget = ref<ReportTarget | null>(null)

/**
 * 页面级登录提示。
 *
 * 举报弹层里的登录由 `ReportPrompt` 自己订阅身份面渲染（它要把登录盖在自己的 sheet 上），
 * 页面级只负责“打开举报弹层之前”的那次登录；两者同时画会把同一个提示叠两层。
 */
const pagePrompt = computed(() => prompt.value?.action === 'report' && reportTarget.value ? null : prompt.value)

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
  updateAnchor,
} = useInlineAdPlacement('publicPost', '.community-page__scroll', () => [
  post.value,
  postStatus.value,
  replies.value,
  tiles.value,
  ownershipAvailable.value,
], {
  readBottomOverlay: () => postStatus.value === 'ready' ? '#public-post-reply-bar' : undefined,
})
const { count: adAfter } = getAdvertisingPlacement('publicPost')
const visibleReplies = computed(() => postStatus.value === 'ready' && post.value ? replies.value.items : [])
const entries = computed(() => withInlineAdAnchor(visibleReplies.value, reply => reply.replyId, adEnabled ? adAfter : undefined))
const adContentReady = computed(() => postStatus.value === 'ready' && !!post.value && !refreshingPost.value
  && (replies.value.status === 'ready' || replies.value.status === 'loading-more' || replies.value.status === 'more-error')
  && !tiles.value.some(tile => tile.status === 'loading'))
const hasPendingImageRetry = computed(() => tiles.value.some(tile => tile.status === 'failed' || tile.previewStatus === 'failed'))

const canDeletePost = computed(() => ownershipAvailable.value && post.value?.mine === true)
const contentActionReply = computed(() => {
  const target = contentActionTarget.value
  return target?.targetType === 'reply' ? replies.value.items.find(item => item.replyId === target.targetId) : undefined
})
const contentActionDelete = computed(() => contentActionTarget.value?.targetType === 'post'
  ? canDeletePost.value
  : ownershipAvailable.value && contentActionReply.value?.mine === true)
const contentActionName = computed(() => contentActionTarget.value?.targetType === 'reply' ? '回复' : '帖子')
const contentStyle = computed(() => ({ paddingBottom: `${24 + (postStatus.value === 'ready' ? 0 : layout.value.bottomInset)}px` }))
const deleteTitle = computed(() => deleteKind.value === 'post' ? '删除帖子' : '删除回复')
const deleteDescription = computed(() => deleteKind.value === 'post'
  ? '删除后，帖子与所属回复将从社区移除。'
  : '删除后，这条回复将从帖子中移除。')

let postId = ''
let unloaded = false
let previouslyVisible = false
let readVersion = 0
let pager: ReturnType<typeof createCommunityPager<ReplyItem>> | undefined
/** 当前 pager 是用哪个会话建立的；会话换了就必须重建，不能沿用旧读取。 */
let pagerToken: string | undefined
let replyCommand: ReturnType<typeof communityCommand<'community.createReply'>> | undefined
let deletion: Deletion | undefined
const pendingDeletions = new Map<string, Deletion>()

const confirmation = communitySources.confirmations((state) => {
  busy.value = state.busy
})

function closeReport() {
  if (reportTarget.value) {
    reportTarget.value = null
    syncTabBar()
  }
}

function closeContentActions() {
  if (contentActionTarget.value) {
    contentActionTarget.value = null
    syncTabBar()
  }
}

function markMissing() {
  readVersion++
  pager?.dispose()
  images.leave()
  post.value = null
  ownershipAvailable.value = false
  refreshingPost.value = false
  postStatus.value = 'missing'
  closeContentActions()
  closeReport()
}

async function loadForViewer(sessionToken: string | undefined, keepContent = false) {
  if (!postId.trim() || removed.value.has(postId)) {
    markMissing()
    return
  }

  const version = ++readVersion
  // 写回之后的重取（回复成功、删除成功）用 `keepContent`：此时正文还在屏幕上。
  // 重建 pager 会先发一帧空列表（`reset` 的 `loading`），回复列表先消失再出现，
  // 用户看到的就是内容闪一下。同一份会话下沿用原 pager 刷新，列表保持可见。
  const reusePager = keepContent && pager !== undefined && pagerToken === sessionToken
  if (!reusePager) {
    pager?.dispose()
    pager = undefined
    pagerToken = undefined
  }
  refreshingPost.value = keepContent
  if (!keepContent) {
    images.leave()
    postStatus.value = 'loading'
    ownershipAvailable.value = false
  }
  try {
    const detail = await communitySources.reads.post({ postId }, sessionToken)
    if (unloaded || version !== readVersion) {
      return
    }
    const ownScope = sessionToken !== undefined && identity.currentCredential()?.sessionToken === sessionToken
    if (version !== readVersion) {
      return
    }
    post.value = detail
    // 公开详情的有序 `imageIds` 就是取图依据：图票按 view 分级，本人页才用 `mine`。
    images.setSource({
      postId,
      revision: detail.revision,
      imageIds: detail.imageIds,
      scope: detail.mine && ownScope ? { view: 'mine', sessionToken } : { view: 'public' },
    })
    postStatus.value = 'ready'
    ownershipAvailable.value = ownScope

    if (reusePager && pager) {
      void pager.refresh()
      return
    }
    pager = createCommunityPager(
      cursor => communitySources.reads.replies({ postId, cursor }, sessionToken),
      item => item.replyId,
      (state, error) => {
        if (isMissingPost(error)) {
          markMissing()
          return
        }
        replies.value = state
        replyError.value = '请稍后重试。'
      },
    )
    pagerToken = sessionToken
    void pager.reset()
  }
  catch (error) {
    if (unloaded || version !== readVersion) {
      return
    }
    if (isMissingPost(error)) {
      markMissing()
    }
    else {
      images.leave()
      ownershipAvailable.value = false
      postError.value = '请稍后重试。'
      postStatus.value = 'error'
    }
  }
  finally {
    if (!unloaded && version === readVersion) {
      refreshingPost.value = false
    }
  }
}

const viewer = bindCommunityOwnership(identity, (sessionToken) => {
  ownershipAvailable.value = false
  if (!unloaded && postId && postStatus.value !== 'missing') {
    void loadForViewer(sessionToken)
  }
})

watch(removed, (ids) => {
  if (ids.has(postId) && postStatus.value !== 'missing') {
    markMissing()
  }
})

function loadPost(keepContent = false) {
  return loadForViewer(viewer.token(), keepContent)
}

onLoad((options) => {
  postId = options?.postId ?? ''
  void loadPost()
})
onShow(() => {
  layout.value = readWindowLayout()
  const returnedFromPreview = images.show()
  viewer.refresh()
  if (previouslyVisible && !returnedFromPreview && postStatus.value === 'ready') {
    void loadPost(true)
  }
  previouslyVisible = true
})
onHide(images.hide)
onResize(() => {
  layout.value = readWindowLayout()
})
// 登录提示是一层覆盖，原生底栏不随它显隐：`BottomActionBar` 的 `covered` 只能盖住页面内容，
// tab 栏的隐藏由 `syncTabBar` 控制。提示出现/消失要和 replyOpen/deleteKind 同权参与。
// 卸载后不再调：`useCommunityLoginPrompt` 会在 onUnload 解除订阅，这里再按 `unloaded` 兜一层。
watch(prompt, () => {
  if (unloaded) {
    return
  }
  syncTabBar(!!prompt.value || replyOpen.value || !!deleteKind.value)
})
onUnload(() => {
  unloaded = true
  confirmation.dispose()
  disposeLoginPrompt()
  viewer.dispose()
  pager?.dispose()
})

function retryReplies() {
  void pager?.refresh()
}

function retryPost() {
  if (postStatus.value === 'error') {
    void loadPost()
  }
}

function loadMore() {
  void pager?.loadMore()
}

function reachBottom() {
  if (post.value && replies.value.status === 'ready') {
    loadMore()
  }
}

function openImage(imageId: string) {
  return runOperation(() => images.open(imageId))
}

async function openReply() {
  if (!(postStatus.value === 'ready' && !deleteKind.value && !reportTarget.value && !busy.value)) {
    return
  }
  // 写回复需要登录：点入口就校验，登录成功后直接打开输入框，不用再点一次。
  const access = await communitySources.gate.guardOperation('community.reply')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      wx.showToast({ title: access.message, icon: 'none' })
    }
    return
  }
  if (postStatus.value !== 'ready' || deleteKind.value || reportTarget.value || busy.value) {
    return
  }
  replyOpen.value = true
  syncTabBar(true)
}

function openContentActions(targetType: ReportTarget['targetType'], targetId: string) {
  if (postStatus.value === 'ready' && !contentActionTarget.value && !reportTarget.value && !replyOpen.value && !deleteKind.value && !busy.value) {
    contentActionTarget.value = { targetType, targetId }
    syncTabBar(true)
  }
}

async function openReport(targetType: ReportTarget['targetType'], targetId: string) {
  if (!(postStatus.value === 'ready' && !reportTarget.value && !replyOpen.value && !deleteKind.value && !busy.value)) {
    return
  }
  // 举报需要登录：点入口先校验，登录成功后回到原来的举报原因选择。
  const access = await communitySources.gate.guardOperation('community.report')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      wx.showToast({ title: access.message, icon: 'none' })
    }
    return
  }
  if (postStatus.value !== 'ready' || reportTarget.value || replyOpen.value || deleteKind.value || busy.value) {
    return
  }
  reportTarget.value = { targetType, targetId }
  syncTabBar(true)
}

function editReply(event: { detail: { value: string } }) {
  if (!busy.value && !replyRetryOriginal.value) {
    replyDraft.value = event.detail.value
    replyFeedback.value = ''
    replySendFailed.value = false
  }
}

function closeReply() {
  if (!busy.value) {
    replyOpen.value = false
    syncTabBar()
  }
}

async function sendReply() {
  if (!replyOpen.value || !post.value || postStatus.value !== 'ready' || busy.value || replyExpired.value) {
    return
  }

  const result = validateReplyDraft(postId, replyDraft.value)
  if ('error' in result) {
    replyFeedback.value = result.error
    return
  }
  if (replyCommand?.input.body !== result.input.body) {
    replyRejected.value = false
    replyCommand = communityCommand('community.createReply', result.input)
  }
  if (replyRejected.value) {
    replyFeedback.value = '请先修改未通过审核的回复。'
    return
  }

  const command = replyCommand
  const outcome = await confirmation.confirm(command)
  if (outcome.status === 'saved') {
    replyDraft.value = ''
    replyFeedback.value = ''
    replySendFailed.value = false
    replyRetryOriginal.value = false
    replyCommand = undefined
    closeReply()
    if (post.value) {
      post.value = { ...post.value, replyCount: outcome.data.replyCount }
    }
    wx.showToast({ title: '回复已发送', icon: 'none' })
    void loadPost(true)
  }
  if (outcome.status === 'failed') {
    replyFeedback.value = outcome.message
    replySendFailed.value = true
    replyRetryOriginal.value = command.attempt?.uncertain === true
    replyExpired.value = outcome.error?.code === 'REQUEST_EXPIRED' || outcome.error?.code === 'CONFLICT'
    replyRejected.value = outcome.error?.code === 'CONTENT_REJECTED'
    if (outcome.error?.code === 'NOT_FOUND') {
      void loadPost(true)
    }
  }
}

function ownsContent(sessionToken: string | undefined): boolean {
  return ownershipAvailable.value && viewer.matches(sessionToken)
}

function openDelete(target: Deletion) {
  deletion = target
  deleteKind.value = target.kind
  deleteFeedback.value = ''
  deleteBlocked.value = false
  syncTabBar(true)
}

async function offerDeletePost() {
  const current = post.value
  if (!(current?.mine && ownsContent(identity.currentCredential()?.sessionToken) && !reportTarget.value && !replyOpen.value && !deleteKind.value && !busy.value)) {
    return
  }
  // 删除需要登录：会话在停留期间过期时先弹登录，成功后继续原来的删除确认。
  const access = await communitySources.gate.guardOperation('community.delete')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      deleteFeedback.value = access.message
      deleteKind.value = 'post'
    }
    return
  }
  if (postStatus.value !== 'ready' || !post.value?.mine || deleteKind.value) {
    return
  }
  const postId = current.postId
  const key = `post:${postId}:${current.revision}`
  openDelete(pendingDeletions.get(key) ?? {
    kind: 'post',
    key,
    command: communityCommand('community.deletePost', { postId, expectedRevision: current.revision }),
  })
}

async function offerDeleteReply(reply: ReplyItem) {
  if (!(reply.mine && ownsContent(identity.currentCredential()?.sessionToken) && !reportTarget.value && !replyOpen.value && !deleteKind.value && !busy.value)) {
    return
  }
  const access = await communitySources.gate.guardOperation('community.delete')
  if (access.status !== 'ready') {
    if (access.status === 'failed') {
      deleteFeedback.value = access.message
      deleteKind.value = 'reply'
    }
    return
  }
  if (postStatus.value !== 'ready' || deleteKind.value) {
    return
  }
  const key = `reply:${reply.replyId}`
  openDelete(pendingDeletions.get(key) ?? {
    kind: 'reply',
    key,
    command: communityCommand('community.deleteReply', { replyId: reply.replyId }),
  })
}

function performContentAction() {
  const target = contentActionTarget.value
  if (!target) {
    return
  }
  const shouldDelete = contentActionDelete.value
  const reply = contentActionReply.value
  closeContentActions()
  if (target.targetType === 'reply' && !reply) {
    return
  }
  if (!shouldDelete) {
    void openReport(target.targetType, target.targetId)
  }
  else if (target.targetType === 'post') {
    void offerDeletePost()
  }
  else if (reply) {
    void offerDeleteReply(reply)
  }
}

function closeDelete() {
  if (!busy.value) {
    deletion = undefined
    deleteKind.value = ''
    syncTabBar()
  }
}

async function deleteContent() {
  const target = deletion
  if (!target || !deleteKind.value || deleteBlocked.value || busy.value) {
    return
  }
  const authorize = (token: string) => {
    if (!ownsContent(token) || postStatus.value !== 'ready') {
      return '暂时无法确认内容归属，请稍后重试。'
    }
    if (target.kind === 'post' && (!post.value?.mine || post.value.revision !== target.command.input.expectedRevision)) {
      return '帖子状态或归属已变化，请返回查看最新状态。'
    }
    if (target.kind === 'reply' && !replies.value.items.some(item => item.replyId === target.command.input.replyId && item.mine)) {
      return '暂时无法确认回复归属，请返回查看最新状态。'
    }
  }

  const outcome = await confirmation.confirm(target.command, authorize)
  if (outcome.status === 'saved') {
    pendingDeletions.delete(target.key)
    closeDelete()
    wx.showToast({ title: target.kind === 'post' ? '帖子已删除' : '回复已删除', icon: 'none' })
    if (target.kind === 'post') {
      // 帖子删掉之后这一页已经没有主体：继续停在详情只会显示「内容已不可用」，
      // 看起来像操作失败。删成功就应该回到社区列表（有栈则返回，无栈切社区 tab），
      // 列表那边已由 `removePublicPost` 剔除这条帖子。
      removePublicPost(target.command.input.postId)
      void goBack('community')
    }
    else {
      const { replyId } = target.command.input
      replies.value = { ...replies.value, items: replies.value.items.filter(reply => reply.replyId !== replyId) }
      void loadPost(true)
    }
  }
  if (outcome.status === 'failed') {
    deleteFeedback.value = outcome.message
    if (outcome.error?.code === 'CONFLICT' || outcome.error?.code === 'NOT_FOUND' || outcome.error?.code === 'REQUEST_EXPIRED') {
      deleteBlocked.value = true
      void loadPost(true)
    }
    if (target.command.attempt?.uncertain && !deleteBlocked.value) {
      pendingDeletions.set(target.key, target)
    }
    else {
      pendingDeletions.delete(target.key)
    }
  }
}

async function back() {
  if (busy.value) {
    return
  }
  images.closePreview()
  try {
    await runOperation(() => {
      const pages = getCurrentPages()
      return postStatus.value === 'missing' && pages[pages.length - 2]?.route !== tabPaths.community
        ? selectTab('community')
        : goBack('community')
    })
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}

async function openTopic(topicId: string) {
  images.closePreview()
  try {
    await runOperation(() => openCommunityTopic(topicId))
  }
  catch {
    wx.showToast({ title: '暂无法打开话题，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme community-page">
    <AppHeader title="帖子详情" :layout="layout" show-back @back="back" />

    <scroll-view
      class="community-page__scroll"
      scroll-y
      :enhanced="adEnabled"
      :bindscroll="scrollEvent"
      @scrolltolower="reachBottom"
    >
      <view
        class="community-page__content community-detail"
        :style="contentStyle"
      >
        <CommunityStatus v-if="postStatus === 'loading'" title="正在加载帖子…" />
        <view v-else-if="postStatus === 'missing'" class="community-detail__unavailable">
          <CommunityStatus
            panel
            icon="error"
            title="内容已不可用"
            description="这篇帖子可能已被删除或下架。"
            action="返回社区"
            @action="back"
          />
        </view>
        <CommunityStatus
          v-else-if="postStatus === 'error'"
          title="暂时无法加载帖子"
          :description="postError"
          action="重试"
          @action="retryPost"
        />
        <template v-else-if="post">
          <view class="community-detail__heading">
            <text class="community-detail__category">{{ categoryLabels[post.category] }}</text>
            <text class="community-detail__title">{{ post.title }}</text>
            <view class="community-detail__byline">
              <text class="community-detail__meta">{{ post.nickname }} · <text v-if="canDeletePost">我发布的 · </text>{{ formatCommunityTime(post.publishedAtMs) }}</text>
              <button class="community-detail__more" aria-label="帖子操作" @tap="openContentActions('post', post.postId)">⋯</button>
            </view>
          </view>
          <text class="community-detail__body">{{ post.body }}</text>
          <CommunityTopicTags :topics="post.topics" @select="openTopic" />
          <CommunityPostImages
            v-if="tiles.length"
            :tiles="tiles"
            @open="openImage"
            @image-load="updateAnchor"
            @render-error="images.failedToRender"
          />
          <PublicScoreAttachment v-if="post.attachment" :attachment="post.attachment" />

          <text class="community-detail__reply-count">{{ post.replyCount ? `回复 · ${post.replyCount}` : '回复' }}</text>
          <CommunityStatus
            v-if="(replies.status === 'loading' || replies.status === 'refreshing') && replies.items.length === 0"
            title="正在加载回复…"
          />
          <text
            v-else-if="replies.status === 'ready' && replies.items.length === 0 && !replies.hasMore"
            class="community-detail__no-replies"
          >
            暂无回复，分享你的经验。
          </text>
        </template>

        <template v-for="{ key, item: reply } in entries" :key="key">
          <view v-if="reply" class="community-reply">
            <view class="community-detail__byline">
              <text class="community-detail__meta">{{ ownershipAvailable && reply.mine ? '我' : reply.nickname }} · {{ formatCommunityTime(reply.publishedAtMs) }}</text>
              <button
                class="community-detail__more community-detail__more--reply"
                aria-label="回复操作"
                @tap="openContentActions('reply', reply.replyId)"
              >
                ⋯
              </button>
            </view>
            <text class="community-detail__body community-reply__body">{{ reply.body }}</text>
          </view>
          <InlineAd
            v-else
            page="publicPost"
            :ad-unit-ids="adUnitIds"
            :content-ready="adContentReady"
            :valid-item-count="visibleReplies.length"
            :has-pending-image-retry="hasPendingImageRetry"
            :operation-active="operationActive || !!contentActionTarget || replyOpen || !!deleteKind || !!reportTarget || !!prompt || busy"
            :speed-test-active="speedTestActive"
            :viewport="viewport"
            :layout-revision="layoutRevision"
            :scroll-selector="scrollSelector"
            @layoutchange="restoreScroll"
          />
        </template>

        <template v-if="postStatus === 'ready' && post">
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
        </template>
      </view>
    </scroll-view>

    <view v-if="postStatus === 'ready'" id="public-post-reply-bar" class="community-detail__reply-bar">
      <BottomActionBar :bottom-inset="layout.bottomInset">
        <button class="community-primary community-write-reply" @tap="openReply">
          写回复
        </button>
      </BottomActionBar>
    </view>

    <ActionOverlay
      :open="!!contentActionTarget"
      kind="sheet"
      :title="`${contentActionName}操作`"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      :confirm-label="`${contentActionDelete ? '删除' : '举报'}${contentActionName}`"
      :confirm-tone="contentActionDelete ? 'danger' : 'outline'"
      @close="closeContentActions"
      @confirm="performContentAction"
    />

    <ActionOverlay
      :open="replyOpen"
      kind="sheet"
      :title="replySendFailed ? '回复 · 发送失败' : '写回复'"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      :close-on-backdrop="false"
      :confirm-label="busy ? '处理中…' : replySendFailed ? '重新发送' : '发送回复'"
      :confirm-disabled="replyExpired || postStatus !== 'ready'"
      @close="closeReply"
      @confirm="sendReply"
    >
      <textarea
        class="community-reply__input"
        aria-label="回复正文"
        placeholder="写下你的回复"
        :value="replyDraft"
        :maxlength="-1"
        :disabled="busy || !!prompt || replyRetryOriginal"
        :show-confirm-bar="false"
        @input="editReply"
      />
      <text v-if="replyFeedback" class="community-reply__hint" role="alert">{{ replyFeedback }}</text>
      <text v-else-if="postStatus === 'missing'" class="community-write-error" role="alert">帖子已不可用。</text>
      <text v-else class="community-reply__hint">可填写 1–{{ textLimits.reply }} 字</text>
    </ActionOverlay>

    <ActionOverlay
      :open="!!deleteKind"
      kind="sheet"
      :title="deleteTitle"
      :description="deleteDescription"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      :close-on-backdrop="false"
      close-label="取消"
      :confirm-label="busy ? '处理中…' : '确认删除'"
      :confirm-disabled="deleteBlocked || postStatus === 'missing'"
      confirm-tone="danger"
      @close="closeDelete"
      @confirm="deleteContent"
    >
      <text v-if="deleteFeedback" class="community-write-error" role="alert">{{ deleteFeedback }}</text>
    </ActionOverlay>
    <IdentityLogin :prompt="pagePrompt" @login="login" @cancel="cancelLogin" />
    <ReportPrompt :target="reportTarget" :bottom-inset="layout.bottomInset" :top-inset="sheetTopInset" @close="closeReport" />
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.community-detail {
  padding-top: 22px;
}

.community-detail__unavailable {
  margin-top: min(10vh, 92px);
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

.community-detail__no-replies {
  display: block;
  margin-top: 16px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-detail__meta {
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-detail__category {
  font-size: 11px;
  font-weight: 500;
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

.community-detail__reply-bar {
  flex: none;
}

.community-write-reply {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 49px;
}

.community-detail__byline {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: center;
}

.community-detail__byline .community-detail__meta {
  flex: 1 1 136px;
  min-width: 0;
}

.community-detail__more {
  box-sizing: border-box;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  margin: 0 0 0 auto;
  font-size: 18px;
  font-weight: 700;
  line-height: 1;
  color: var(--ps-color-muted);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 50%;
}

.community-detail__more--reply {
  background: transparent;
  border-color: transparent;
}

.community-detail__more::after {
  border: 0;
}

.community-reply__input {
  box-sizing: border-box;
  width: 100%;
  height: 111px;
  padding: 10px 12px;
  font-size: 15px;
  line-height: 22px;
  color: var(--ps-color-text);
  background: var(--ps-color-neutral);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.community-reply__hint {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.community-write-error {
  display: block;
  padding: 8px 10px;
  margin-top: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-alert);
  background: var(--ps-color-alert-soft);
  border-radius: 8px;
}
</style>
