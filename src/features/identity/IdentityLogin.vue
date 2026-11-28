<script setup lang="ts">
import type { IdentityPrompt } from './contracts.ts'
import { computed } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'

const props = withDefaults(defineProps<{
  prompt: IdentityPrompt | null
  layer?: number
}>(), { layer: 1 })

const emit = defineEmits<{
  login: []
  cancel: []
}>()

const busy = computed(() => props.prompt?.status === 'logging-in')
const failed = computed(() => props.prompt?.status === 'failed')
const title = computed(() => {
  if (busy.value) {
    return '正在登录'
  }
  return failed.value ? '暂时无法登录' : '使用微信登录'
})
const description = computed(() => {
  if (busy.value) {
    return '登录成功后会回到刚才的操作。'
  }
  if (failed.value) {
    return props.prompt?.error?.retryable
      ? '请检查网络后重试。返回后可继续查看成绩和草稿。'
      : '返回后可继续查看成绩和草稿。'
  }
  return props.prompt?.description
})
const confirmLabel = computed(() => {
  if (failed.value) {
    return props.prompt?.error?.retryable ? '重新登录' : undefined
  }
  return busy.value ? '正在登录' : '使用微信登录'
})
</script>

<template>
  <ActionOverlay
    :open="!!prompt"
    kind="dialog"
    :title="title"
    :description="description"
    :busy="busy"
    :layer="layer"
    :close-on-backdrop="false"
    :close-label="failed ? '返回' : '稍后'"
    :confirm-label="confirmLabel"
    @confirm="emit('login')"
    @close="emit('cancel')"
  >
    <template #icon>
      <image
        class="identity-login__icon"
        src="/features/identity/login-shield.png"
        mode="aspectFit"
        aria-hidden="true"
      />
    </template>
  </ActionOverlay>
</template>

<style scoped>
.identity-login__icon {
  flex: 0 0 37px;
  width: 37px;
  height: 37px;
}
</style>
