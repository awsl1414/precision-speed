<script setup lang="ts">
import type { ModerationAccessState } from './access.ts'
import ModerationStatus from './ModerationStatus.vue'

defineProps<{ state: ModerationAccessState }>()

const emit = defineEmits<{ retry: [], community: [] }>()
</script>

<template>
  <view class="moderation-gate">
    <ModerationStatus
      v-if="state.phase === 'forbidden'"
      icon="shield"
      title="无法访问举报处理"
      description="该功能向具备维护权限的用户开放。"
      action="返回社区"
      @action="emit('community')"
    />
    <ModerationStatus
      v-else-if="state.phase === 'login'"
      icon="shield"
      title="登录后查看举报"
      description="使用微信登录以核验维护权限。"
      action="使用微信登录"
      @action="emit('retry')"
    />
    <ModerationStatus
      v-else-if="state.phase === 'error'"
      title="暂时无法访问举报处理"
      :description="state.message"
      action="重试"
      @action="emit('retry')"
    />
    <ModerationStatus v-else icon="shield" title="正在核验维护权限…" />
  </view>
</template>

<style scoped>
.moderation-gate {
  padding: min(13vh, 108px) var(--ps-page-gutter) 24px;
}
</style>
