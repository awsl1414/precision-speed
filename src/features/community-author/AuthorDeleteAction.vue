<script setup lang="ts">
import type { AuthorPostSummary } from '../../../shared/cloud/community-author'
import { onUnmounted, ref } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { bindCommunityOwnership } from '../community/ownership'
import { createCommunityConfirmation } from '../community/runtime'
import { communityCommand } from '../community/write'
import { canDeleteUnpublished } from './contracts'
import { authorDrafts } from './runtime'

const props = defineProps<{
  post: Pick<AuthorPostSummary, 'postId' | 'revision' | 'state'>
  disabled?: boolean
  topInset?: number
  bottomInset?: number
}>()
const emit = defineEmits<{ removed: [] }>()
const { identity } = cloudRuntime
const open = ref(false)
const busy = ref(false)
const message = ref('')
const retrySameRequest = ref(false)
let token: string | undefined
let command: ReturnType<typeof communityCommand<'community.deletePost'>> | undefined
const viewer = bindCommunityOwnership(identity, (current) => {
  if (token && current !== token) {
    open.value = false
    token = undefined
    command = undefined
  }
})
const confirmation = createCommunityConfirmation(() => {})
onUnmounted(() => {
  confirmation.dispose()
  viewer.dispose()
})

function show() {
  const sessionToken = viewer.token()
  if (props.disabled || !viewer.matches(sessionToken) || !canDeleteUnpublished(props.post)) {
    return
  }
  const { postId, revision } = props.post
  if (token !== sessionToken || command?.input.postId !== postId || command.input.expectedRevision !== revision) {
    token = sessionToken
    command = communityCommand('community.deletePost', { postId, expectedRevision: revision, unpublishedOnly: true })
    message.value = ''
    retrySameRequest.value = false
  }
  open.value = true
}

async function remove() {
  const pending = command
  const sessionToken = token
  if (!open.value || busy.value || !pending || !viewer.matches(sessionToken)) {
    return
  }
  busy.value = true
  try {
    const result = await confirmation.confirm(pending, (current) => {
      if (current !== sessionToken || !viewer.matches(sessionToken) || command !== pending) {
        return '请使用原微信账号重新登录。'
      }
      if (!canDeleteUnpublished(props.post) || props.post.postId !== pending.input.postId
        || props.post.revision !== pending.input.expectedRevision) {
        return '帖子状态已变化，请查看最新状态。'
      }
    })
    if (!viewer.matches(sessionToken) || command !== pending) {
      return
    }
    if (result.status === 'saved') {
      authorDrafts.forgetPost(pending.input.postId)
      open.value = false
      command = undefined
      emit('removed')
    }
    else {
      message.value = result.status === 'failed' ? result.message : '暂时无法删除，请重试。'
      retrySameRequest.value = result.status === 'failed' && pending.attempt?.uncertain === true && (result.error?.retryable ?? true)
    }
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <view v-if="canDeleteUnpublished(post)" class="author-delete">
    <button class="community-more author-delete__button" :disabled="disabled || busy" @tap="show">
      删除帖子
    </button>
    <ActionOverlay
      :open="open"
      :kind="message ? 'dialog' : 'sheet'"
      title="删除这篇帖子？"
      :description="message || '帖子和其中的图片会一并删除。'"
      :busy="busy"
      :top-inset="topInset"
      :bottom-inset="bottomInset"
      close-label="取消"
      :confirm-label="message ? '重试删除' : '确认删除'"
      confirm-tone="danger"
      hide-dismiss
      paired-actions
      @close="open = false"
      @confirm="remove"
    >
      <text v-if="retrySameRequest" class="author-delete__message">再次确认可重试同一删除请求。</text>
    </ActionOverlay>
  </view>
</template>

<style scoped>
@import '../community/read.wxss';

.author-delete__button {
  width: 100%;
  margin: 8px 0 0;
  color: var(--ps-color-alert);
}

.author-delete__message {
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}
</style>
