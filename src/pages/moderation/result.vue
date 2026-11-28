<script setup lang="ts">
import type { ReportResult } from '../../features/moderation/report-prompt.ts'
import { onLoad, onResize, onShow, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import ModerationStatus from '../../features/moderation/ModerationStatus.vue'
import { goBack } from '../../platform/wechat/navigation.ts'
import { readWindowLayout } from '../../platform/wechat/window-layout.ts'

definePageJson({ navigationBarTitleText: '举报结果' })

const layout = ref(readWindowLayout())
const result = ref<ReportResult>()

onLoad((options) => {
  if (options?.result === 'submitted' || options?.result === 'duplicate') {
    result.value = options.result
  }
})

function updateLayout() {
  layout.value = readWindowLayout()
}

onShow(updateLayout)
onResize(updateLayout)

async function back() {
  try {
    await goBack('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme">
    <AppHeader title="举报结果" :layout="layout" show-back @back="back" />
    <view class="report-result" :style="{ paddingBottom: `${layout.bottomInset + 24}px` }">
      <ModerationStatus
        v-if="result === 'submitted'"
        icon="check"
        title="举报已提交"
        description="维护者会查看这条举报。"
        action="返回帖子"
        @action="back"
      />
      <ModerationStatus
        v-else-if="result === 'duplicate'"
        icon="check"
        title="已举报过此内容"
        description="这条内容已有你提交的举报记录。"
        action="返回帖子"
        @action="back"
      />
      <ModerationStatus v-else title="举报结果不可用" action="返回" @action="back" />
    </view>
  </view>
</template>

<style scoped>
.report-result {
  padding: min(13vh, 108px) var(--ps-page-gutter) 24px;
}
</style>
