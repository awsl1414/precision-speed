<script setup lang="ts">
import type { CommunityCategory } from '../../features/community/index'
import type { IdentityPrompt } from '../../features/identity/index'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'
import { authorStateLabels, isReviewFailure } from '../../features/community-author/contracts'
import { authorAccount, createAuthorDraft, createAuthorDraftSubmission, prepareAuthorDraft } from '../../features/community-author/draft'
import { authorDrafts, communityAuthor } from '../../features/community-author/runtime'
import { categoryLabels } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { createCommunityConfirmation } from '../../features/community/runtime'
import { textLimits } from '../../features/community/text-draft'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { goBack, openPage, syncTabBar } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '发布帖子', disableScroll: true })

const categories = Object.keys(categoryLabels) as CommunityCategory[]
const layout = ref(readWindowLayout())
const { identity } = cloudRuntime
const current = ref(createAuthorDraft())
const draft = computed(() => current.value.text)
const confirmationOpen = ref(false)
const busy = ref(false)
const prompt = ref<IdentityPrompt | null>(null)
const error = ref('')
const navigating = ref(false)
const account = ref<string>()
const continuation = ref<'none' | 'loading' | 'ready' | 'missing'>('none')
const recovering = computed(() => !!current.value.attempt)
const readOnly = computed(() => continuation.value !== 'none'
  && (continuation.value !== 'ready' || current.value.owner !== account.value))
const result = computed(() => current.value.owner === account.value && !isReviewFailure(current.value.post)
  ? current.value.post
  : undefined)

let requested: { postId: string, revision: number } | undefined
let mayResume = true
let unloaded = false
const viewer = bindCommunityOwnership(identity, (token) => {
  account.value = token ? authorAccount(identity) : undefined
})

const confirmation = createCommunityConfirmation((state) => {
  prompt.value = state.prompt
  syncTabBar(confirmationOpen.value)
})
const submission = createAuthorDraftSubmission({ identity, author: communityAuthor, confirmation, retain: authorDrafts.retain })

async function resume() {
  const session = await identity.refreshSession()
  if (unloaded || !mayResume) {
    return
  }
  const owner = session.status === 'valid' ? authorAccount(identity) : undefined
  if (requested) {
    const saved = authorDrafts.forPost(owner, requested.postId, requested.revision)
    continuation.value = saved ? 'ready' : 'missing'
    if (saved) {
      current.value = saved
    }
  }
  else if (current.value.text.category === '' && !current.value.text.title && !current.value.text.body) {
    current.value = authorDrafts.unresolved(owner) ?? current.value
  }
  mayResume = false
}

onLoad((options) => {
  if (options?.postId) {
    requested = { postId: options.postId, revision: Number(options.revision) }
    continuation.value = 'loading'
  }
})
onShow(() => {
  layout.value = readWindowLayout()
  if (mayResume) {
    void resume()
  }
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(() => {
  unloaded = true
  confirmation.dispose()
  viewer.dispose()
})

function edit(field: 'category' | 'title' | 'body', value: string) {
  if (recovering.value || busy.value || confirmationOpen.value || readOnly.value) {
    return
  }
  mayResume = false
  if (field === 'category') {
    draft.value.category = value as CommunityCategory
  }
  else {
    draft.value[field] = value
  }
  error.value = ''
}

function prepare() {
  if (busy.value || confirmationOpen.value || result.value || readOnly.value) {
    return
  }
  mayResume = false
  const validation = prepareAuthorDraft(current.value)
  if ('error' in validation) {
    error.value = validation.error
    return
  }
  if (!recovering.value) {
    error.value = ''
  }
  confirmationOpen.value = true
  syncTabBar(true)
}

function closeConfirmation() {
  if (!busy.value) {
    confirmationOpen.value = false
    syncTabBar()
  }
}

async function openResult() {
  const post = result.value
  if (navigating.value || !post) {
    return
  }
  navigating.value = true
  try {
    const path = post.state === 'published' ? 'pages/community/detail' : 'pages/community/mine'
    await wx.redirectTo({ url: `/${path}?postId=${encodeURIComponent(post.postId)}` })
  }
  catch {
    wx.showToast({ title: '暂时无法打开帖子，请重试', icon: 'none' })
  }
  finally {
    navigating.value = false
  }
}

async function publish() {
  if (!confirmationOpen.value || busy.value || readOnly.value) {
    return
  }
  busy.value = true
  try {
    const message = await submission.submit(current.value)
    if (unloaded) {
      return
    }
    error.value = message
  }
  finally {
    busy.value = false
  }
  if (result.value) {
    closeConfirmation()
    wx.showToast({ title: authorStateLabels[result.value.state], icon: 'none' })
    void openResult()
  }
}

async function openMine() {
  try {
    await openPage({ path: 'pages/community/mine' })
  }
  catch {
    wx.showToast({ title: '暂无法打开我的发帖，请重试', icon: 'none' })
  }
}

async function back() {
  if (!busy.value) {
    try {
      await goBack('community')
    }
    catch {
      wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
    }
  }
}
</script>

<template>
  <view class="ps-theme community-page">
    <AppHeader title="发布帖子" :layout="layout" show-back @back="back">
      <template #actions>
        <button v-if="account" class="community-more compose-mine" :disabled="busy" @tap="openMine">
          我的发帖
        </button>
      </template>
    </AppHeader>

    <scroll-view class="community-page__scroll" scroll-y>
      <view v-if="result" class="community-page__content compose-form">
        <text>{{ authorStateLabels[result.state] }}</text>
      </view>
      <view v-else-if="readOnly" class="community-page__content compose-form">
        <text>{{ continuation === 'loading' ? '正在查找草稿…' : '当前账号无法恢复这篇帖子的原草稿。' }}</text>
      </view>
      <view v-else class="community-page__content compose-form">
        <text class="compose-form__label">帖子分类</text>
        <view class="compose-form__categories">
          <button
            v-for="category in categories"
            :key="category"
            class="compose-form__category"
            :class="{ 'compose-form__category--selected': draft.category === category }"
            :aria-pressed="draft.category === category"
            :disabled="recovering || confirmationOpen"
            @tap="edit('category', category)"
          >
            {{ categoryLabels[category] }}
          </button>
        </view>

        <text class="compose-form__label">标题</text>
        <input
          class="compose-form__input"
          aria-label="帖子标题"
          placeholder="填写帖子标题"
          :value="draft.title"
          :maxlength="-1"
          :disabled="recovering || confirmationOpen"
          @input="edit('title', $event.detail.value)"
        >
        <text class="compose-form__hint">最多 {{ textLimits.title }} 字</text>

        <text class="compose-form__label">正文</text>
        <textarea
          class="compose-form__body"
          aria-label="帖子正文"
          placeholder="分享你的网络体验或宽带套餐"
          :value="draft.body"
          :maxlength="-1"
          :disabled="recovering || confirmationOpen"
          :show-confirm-bar="false"
          @input="edit('body', $event.detail.value)"
        />
        <text class="compose-form__hint">最多 {{ textLimits.post }} 字</text>
        <text v-if="error && !confirmationOpen" class="compose-form__error" role="alert">{{ error }}</text>
      </view>
    </scroll-view>

    <BottomActionBar v-if="!readOnly" :bottom-inset="layout.bottomInset">
      <button v-if="result" class="community-primary compose-action" :disabled="navigating" @tap="openResult">
        查看帖子
      </button>
      <button v-else class="community-primary compose-action" :disabled="busy" @tap="prepare">
        {{ recovering ? '确认提交状态' : current.post ? '重新提交' : '发布帖子' }}
      </button>
    </BottomActionBar>

    <ActionOverlay
      :open="confirmationOpen && !readOnly"
      kind="sheet"
      :title="recovering ? '确认提交状态' : '确认发布'"
      :description="recovering ? '先查询原草稿的提交结果，必要时重传原请求。' : '通过审核后，社区用户可看到这篇帖子。'"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :close-on-backdrop="false"
      close-label="返回草稿"
      :confirm-label="busy ? '处理中…' : recovering ? '查询提交状态' : '确认发布'"
      @close="closeConfirmation"
      @confirm="publish"
    >
      <view class="compose-preview">
        <text class="compose-form__hint">{{ draft.category ? categoryLabels[draft.category] : '' }}</text>
        <text class="compose-preview__title">{{ draft.title }}</text>
        <text class="compose-preview__body">{{ draft.body }}</text>
      </view>
      <text v-if="error" class="compose-form__error" role="alert">{{ error }}</text>
    </ActionOverlay>
    <IdentityLogin :prompt="prompt" @login="confirmation.login" @cancel="confirmation.cancelLogin" />
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.compose-form {
  padding-top: 24px;
  padding-bottom: 20px;
}

.compose-form__label,
.compose-form__hint,
.compose-form__error,
.compose-preview__title,
.compose-preview__body {
  display: block;
}

.compose-form__label,
.compose-preview__title {
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.compose-form__categories {
  display: flex;
  gap: 8px;
  margin: 10px 0 24px;
}

.compose-form__category {
  min-height: 44px;
  padding: 8px 15px;
  margin: 0;
  font-size: 14px;
  line-height: 28px;
  color: var(--ps-color-text);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-form__category--selected {
  font-weight: 700;
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-color: var(--ps-color-accent);
}

.compose-form__category::after {
  border: 0;
}

.compose-form__input,
.compose-form__body {
  box-sizing: border-box;
  width: 100%;
  padding: 12px;
  margin: 8px 0 4px;
  font-size: 15px;
  line-height: 22px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-form__input {
  height: 48px;
  padding-top: 0;
  padding-bottom: 0;
}

.compose-form__body {
  height: 162px;
}

.compose-form__hint {
  margin-bottom: 20px;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-form__error {
  padding: 10px 12px;
  margin-top: 12px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-alert);
  background: var(--ps-color-alert-soft);
  border-radius: 8px;
}

.compose-preview {
  padding: 12px;
  color: var(--ps-color-text);
  background: var(--ps-color-panel);
  border-radius: 10px;
}

.compose-preview .compose-form__hint {
  margin-bottom: 4px;
}

.compose-preview__title,
.compose-preview__body {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.compose-preview__body {
  margin-top: 8px;
  font-size: 14px;
  line-height: 22px;
}

.compose-action {
  width: 100%;
  min-height: 49px;
}

.compose-mine {
  padding-right: 8px;
  padding-left: 8px;
  margin: 0;
}

button.compose-action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-accent-soft);
}
</style>
