<script setup lang="ts">
import type { CommunityCategory } from '../../features/community/index'
import type { TextPostDraft } from '../../features/community/text-draft'
import type { IdentityPrompt } from '../../features/identity/index'
import { onResize, onShow, onUnload, reactive, ref } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'
import { categoryLabels } from '../../features/community/index'
import { createCommunityConfirmation } from '../../features/community/runtime'
import { textLimits, validatePostDraft } from '../../features/community/text-draft'
import { communityCommand, newCommunityId } from '../../features/community/write'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { goBack, syncTabBar } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '发布帖子', disableScroll: true })

const categories = Object.keys(categoryLabels) as CommunityCategory[]
const layout = ref(readWindowLayout())
const draft = reactive<TextPostDraft>({ category: '', title: '', body: '' })
const confirmationOpen = ref(false)
const busy = ref(false)
const prompt = ref<IdentityPrompt | null>(null)
const error = ref('')
const retryOriginal = ref(false)
const requestExpired = ref(false)
const rejected = ref(false)
const publishedId = ref('')
const navigating = ref(false)

let draftId = newCommunityId()
let command: ReturnType<typeof communityCommand<'community.submitPost'>> | undefined
const confirmation = createCommunityConfirmation((state) => {
  busy.value = state.busy
  prompt.value = state.prompt
  syncTabBar(confirmationOpen.value)
})

onShow(() => {
  layout.value = readWindowLayout()
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(confirmation.dispose)

function editCategory(value: CommunityCategory) {
  if (!retryOriginal.value && !busy.value && !confirmationOpen.value && value !== draft.category) {
    draft.category = value
    error.value = ''
  }
}

function editText(field: 'title' | 'body', event: { detail: { value: string } }) {
  if (!retryOriginal.value && !busy.value && !confirmationOpen.value) {
    draft[field] = event.detail.value
    error.value = ''
  }
}

function prepare() {
  if (busy.value || confirmationOpen.value || publishedId.value || requestExpired.value) {
    return
  }
  const result = validatePostDraft(draftId, draft)
  if ('error' in result) {
    error.value = result.error
    return
  }
  const { category, title, body } = result.input
  const previous = command?.input
  if (!previous || previous.category !== category || previous.title !== title || previous.body !== body) {
    if (rejected.value) {
      // V1 只返回审核问题。恢复已拒绝版本所需的帖子 ID 和 revision 没有读取端口。
      draftId = newCommunityId()
    }
    rejected.value = false
    command = communityCommand('community.submitPost', { ...result.input, draftId })
  }
  if (rejected.value) {
    error.value = '请先修改未通过审核的内容。'
    return
  }
  if (!retryOriginal.value) {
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

async function openPublished() {
  if (navigating.value || !publishedId.value) {
    return
  }
  navigating.value = true
  try {
    await wx.redirectTo({ url: `/pages/community/detail?postId=${encodeURIComponent(publishedId.value)}` })
  }
  catch {
    wx.showToast({ title: '暂时无法打开帖子，请重试', icon: 'none' })
  }
  finally {
    navigating.value = false
  }
}

async function publish() {
  if (!command || !confirmationOpen.value || busy.value || requestExpired.value || rejected.value) {
    return
  }
  const outcome = await confirmation.confirm(command)
  if (outcome.status === 'saved') {
    closeConfirmation()
    publishedId.value = outcome.data.postId
    wx.showToast({ title: '帖子已发布', icon: 'none' })
    void openPublished()
  }
  if (outcome.status === 'failed') {
    error.value = outcome.message
    retryOriginal.value = command.attempt?.uncertain === true
    const code = outcome.error?.code
    requestExpired.value = code === 'REQUEST_EXPIRED' || code === 'CONFLICT'
    rejected.value = code === 'CONTENT_REJECTED'
    if (code === 'REVIEW_UNAVAILABLE') {
      draftId = newCommunityId()
      command = communityCommand('community.submitPost', { ...command.input, draftId })
    }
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
    <AppHeader title="发布帖子" :layout="layout" show-back @back="back" />

    <scroll-view class="community-page__scroll" scroll-y>
      <view v-if="publishedId" class="community-page__content compose-form">
        <text>帖子已发布</text>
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
            :disabled="retryOriginal || confirmationOpen"
            @tap="editCategory(category)"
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
          :disabled="retryOriginal || confirmationOpen"
          @input="editText('title', $event)"
        >
        <text class="compose-form__hint">最多 {{ textLimits.title }} 字</text>

        <text class="compose-form__label">正文</text>
        <textarea
          class="compose-form__body"
          aria-label="帖子正文"
          placeholder="分享你的网络体验或宽带套餐"
          :value="draft.body"
          :maxlength="-1"
          :disabled="retryOriginal || confirmationOpen"
          :show-confirm-bar="false"
          @input="editText('body', $event)"
        />
        <text class="compose-form__hint">最多 {{ textLimits.post }} 字</text>
        <text v-if="error && !confirmationOpen" class="compose-form__error" role="alert">{{ error }}</text>
      </view>
    </scroll-view>

    <BottomActionBar :bottom-inset="layout.bottomInset">
      <button v-if="publishedId" class="community-primary compose-action" :disabled="navigating" @tap="openPublished">
        查看帖子
      </button>
      <button v-else class="community-primary compose-action" :disabled="busy || requestExpired" @tap="prepare">
        {{ retryOriginal ? '继续确认发布' : '发布帖子' }}
      </button>
    </BottomActionBar>

    <ActionOverlay
      :open="confirmationOpen"
      kind="sheet"
      title="确认发布"
      description="发布后，社区用户可看到这篇帖子。"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :close-on-backdrop="false"
      close-label="返回草稿"
      :confirm-label="busy ? '处理中…' : '确认发布'"
      :confirm-disabled="requestExpired || rejected"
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

button.compose-action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-accent-soft);
}
</style>
