<script setup lang="ts">
import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { ReportDetail } from '../../../shared/cloud/moderation.ts'
import { onHide, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import CommunityPostImages from '../../features/community-media/CommunityPostImages.vue'
import { useCommunityImageGroup } from '../../features/community-media/read-runtime.ts'
import { categoryLabels } from '../../features/community/index.ts'
import { bindCommunityOwnership } from '../../features/community/ownership.ts'
import { removePublicPost } from '../../features/community/remove-public-post.ts'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { ModerationError } from '../../features/moderation/client.ts'
import ModerationGate from '../../features/moderation/ModerationGate.vue'
import ModerationStatus from '../../features/moderation/ModerationStatus.vue'
import { describeModerationError, reportReasonLabel, reportStatusLabel } from '../../features/moderation/presentation.ts'
import { moderationSources } from '../../features/moderation/sources.ts'
import { useModerationAccess } from '../../features/moderation/use-moderation-access.ts'
import { goBack, openPage, selectTab } from '../../platform/wechat/navigation.ts'
import { readWindowLayout } from '../../platform/wechat/window-layout.ts'

definePageJson({ navigationBarTitleText: '举报详情', disableScroll: true })

const layout = ref(readWindowLayout())
const { identity, client: moderation, newMutation } = moderationSources
const images = useCommunityImageGroup()
const { tiles } = images
const { state: access, login, run, confirmLogin, cancelLogin } = useModerationAccess()
const report = ref<ReportDetail>()
const loading = ref(false)
const missing = ref(false)
const detailError = ref('')
const notice = ref('')
const confirming = ref(false)
const saving = ref(false)
const saveError = ref('')
const canRetrySave = ref(true)
let reportId = ''
let unloaded = false
let reportToken: string | undefined
let attempt: { revision: number, mutation: CloudMutationV1 } | undefined

function clearReport() {
  reportToken = undefined
  images.leave()
  report.value = undefined
}

function resetIfUnauthorized(phase: 'login' | 'forbidden') {
  if (reportToken) {
    clearReport()
    access.value = { phase }
    confirming.value = false
    attempt = undefined
  }
}

const viewer = bindCommunityOwnership(identity, (token) => {
  if (token !== reportToken) {
    resetIfUnauthorized('login')
  }
})
const unsubscribe = identity.subscribe(({ session }) => {
  if (session.status === 'valid' && !session.identity.canModerate) {
    resetIfUnauthorized('forbidden')
  }
})

async function loadDetail() {
  if (loading.value || saving.value) {
    return
  }
  loading.value = true
  confirming.value = false
  detailError.value = ''
  clearReport()
  access.value = { phase: 'checking' }
  let loadedFor: string | undefined
  try {
    const data = await run((token) => {
      if (!reportId) {
        throw new ModerationError({ code: 'NOT_FOUND', retryable: false })
      }
      loadedFor = token
      return moderation.detail(reportId, token)
    })
    if (!unloaded && data && loadedFor && viewer.matches(loadedFor)
      && data.reportId === reportId) {
      const session = identity.currentSession()
      if (session.status !== 'valid' || !session.identity.canModerate) {
        access.value = { phase: 'forbidden' }
        return
      }
      if (data.state !== 'pending' || (attempt && attempt.revision !== data.targetRevision)) {
        attempt = undefined
        saveError.value = ''
        canRetrySave.value = true
      }
      reportToken = loadedFor
      report.value = data
      missing.value = false
      if (data.targetType === 'post' && data.postId && data.imageIds.length) {
        images.setSource({
          postId: data.postId,
          imageIds: data.imageIds,
          revision: data.targetRevision,
          scope: { view: 'report', reportId, sessionToken: loadedFor },
        })
      }
    }
    else if (!unloaded && data) {
      access.value = { phase: 'login' }
    }
  }
  catch (error) {
    if (!unloaded) {
      missing.value = error instanceof ModerationError && error.code === 'NOT_FOUND'
      detailError.value = describeModerationError(error, '请稍后重试。')
    }
  }
  finally {
    if (!unloaded) {
      loading.value = false
    }
  }
}

onLoad((options) => {
  reportId = options?.reportId?.trim() ?? ''
})
onShow(() => {
  layout.value = readWindowLayout()
  if (images.show()) {
    viewer.refresh()
  }
  else {
    void loadDetail()
  }
})
onHide(() => {
  if (!images.hide()) {
    images.leave()
  }
})
onResize(() => {
  layout.value = readWindowLayout()
})
onUnload(() => {
  unloaded = true
  viewer.dispose()
  unsubscribe()
})

function askToTakeDown() {
  if (!loading.value && !saving.value && report.value?.state === 'pending' && access.value.phase === 'ready') {
    confirming.value = true
  }
}

async function takeDown() {
  const current = report.value
  if (!confirming.value || saving.value || current?.state !== 'pending' || !canRetrySave.value) {
    return
  }
  saving.value = true
  saveError.value = ''
  let reload = false
  try {
    const result = await run((token) => {
      let pending = attempt
      if (!pending) {
        // 安全随机源池空时不能拿伪随机充当幂等键，只能如实拒绝这次写入。
        const mutation = newMutation()
        if (!mutation) {
          throw new ModerationError({ code: 'UNAVAILABLE', retryable: true })
        }
        pending = { revision: current.targetRevision, mutation }
        attempt = pending
      }
      return moderation.takeDown({ reportId, expectedTargetRevision: pending.revision }, token, pending.mutation)
    }, 'write')
    if (unloaded) {
      return
    }
    if (result) {
      if (current.targetType === 'post' && current.postId) {
        images.leave()
        removePublicPost(current.postId)
        reload = true
      }
      if (report.value === current && viewer.matches(reportToken)) {
        report.value = { ...current, state: result.state, outcome: result.outcome }
      }
      confirming.value = false
      attempt = undefined
      notice.value = ''
    }
    else if (access.value.phase !== 'ready') {
      clearReport()
      confirming.value = false
    }
  }
  catch (error) {
    if (unloaded) {
      return
    }
    if (error instanceof ModerationError && (error.code === 'CONFLICT' || error.code === 'REQUEST_EXPIRED' || error.code === 'NOT_FOUND')) {
      attempt = undefined
      confirming.value = false
      notice.value = '举报内容或处理状态已更新，请核对后重新确认。'
      reload = true
    }
    else {
      canRetrySave.value = !(error instanceof ModerationError) || error.retryable
      saveError.value = describeModerationError(error, '下架失败，请稍后重试。')
    }
  }
  finally {
    if (!unloaded) {
      saving.value = false
    }
  }
  if (reload) {
    await loadDetail()
  }
}

async function back() {
  if (saving.value || login.value) {
    return
  }
  images.closePreview()
  try {
    await goBack('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}

async function returnToList() {
  images.closePreview()
  try {
    const pages = getCurrentPages()
    if (pages[pages.length - 2]?.route === 'moderation/pages/index') {
      await goBack('community')
    }
    else {
      await openPage({ path: 'moderation/pages/index' })
    }
  }
  catch {
    wx.showToast({ title: '暂无法返回列表，请重试', icon: 'none' })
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
  <view class="ps-theme moderation-detail">
    <AppHeader title="举报详情" :layout="layout" show-back @back="back" />

    <scroll-view class="moderation-detail__scroll" scroll-y>
      <ModerationGate v-if="access.phase !== 'ready'" :state="access" @retry="loadDetail" @community="returnToCommunity" />
      <view v-else class="moderation-detail__content" :style="{ paddingBottom: `${layout.bottomInset + 24}px` }">
        <ModerationStatus v-if="loading" title="正在加载举报…" />
        <ModerationStatus v-else-if="missing" title="这条举报已不可用" action="返回举报列表" @action="returnToList" />
        <ModerationStatus v-else-if="detailError" title="举报加载失败" :description="detailError" action="重试" @action="loadDetail" />
        <template v-else-if="report">
          <view class="moderation-detail__field">
            <text>举报对象</text>
            <text class="moderation-detail__value">{{ report.targetType === 'post' ? '帖子' : '回复' }}</text>
          </view>
          <view class="moderation-detail__field">
            <text>举报理由</text>
            <text class="moderation-detail__value">{{ reportReasonLabel(report.reason) }}</text>
          </view>
          <view class="moderation-detail__evidence" :class="{ 'moderation-detail__evidence--with-images': tiles.length }">
            <text v-if="report.category" class="moderation-detail__category">{{ categoryLabels[report.category] }}</text>
            <text v-if="report.title" class="moderation-detail__title">{{ report.title }}</text>
            <text class="moderation-detail__body" selectable>{{ report.body ?? (report.preview || '原内容已不可用。') }}</text>
          </view>
          <template v-if="tiles.length">
            <text class="moderation-detail__image-title">被举报帖子的图片</text>
            <CommunityPostImages :tiles="tiles" evidence @open="images.open" @render-error="images.failedToRender" />
          </template>
          <view v-if="notice" class="moderation-detail__notice" aria-live="polite">{{ notice }}</view>
          <button v-if="report.state === 'pending'" class="moderation-detail__action moderation-detail__action--danger" @tap="askToTakeDown">
            下架内容
          </button>
          <ModerationStatus
            v-else
            icon="check"
            :title="reportStatusLabel(report)"
            description="这条举报已处理。"
            action="返回举报列表"
            @action="returnToList"
          />
        </template>
      </view>
    </scroll-view>

    <ActionOverlay
      :open="confirming && access.phase === 'ready'"
      kind="sheet"
      title="确认下架"
      description="下架后，读者会看到内容不可用。作者可看到下架状态。"
      :bottom-inset="layout.bottomInset"
      :top-inset="layout.statusBarHeight + layout.navigationBarHeight"
      :busy="saving"
      close-label="取消"
      :confirm-label="saving ? '正在下架…' : saveError ? '重新下架' : '确认下架'"
      :confirm-disabled="!canRetrySave"
      confirm-tone="danger"
      @close="confirming = false"
      @confirm="takeDown"
    >
      <view v-if="saveError" class="moderation-detail__notice" aria-live="polite">{{ saveError }}</view>
    </ActionOverlay>
    <IdentityLogin :prompt="login" @login="confirmLogin" @cancel="cancelLogin" />
  </view>
</template>

<style scoped>
.moderation-detail {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.moderation-detail__scroll {
  flex: 1 1 0;
  height: 0;
  min-height: 0;
}

.moderation-detail__content {
  padding: 12px var(--ps-page-gutter) 24px;
}

.moderation-detail__field {
  box-sizing: border-box;
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  padding: 9px 14px;
  margin-bottom: 11px;
  font-size: 14px;
  font-weight: 600;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.moderation-detail__value {
  min-width: 0;
  font-size: 13px;
  font-weight: 400;
  color: var(--ps-color-muted);
  text-align: right;
  overflow-wrap: anywhere;
}

.moderation-detail__evidence {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 155px;
  padding: 14px 13px 16px;
  margin: 21px 0 24px;
  overflow-wrap: anywhere;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.moderation-detail__evidence--with-images {
  margin-bottom: 14px;
}

.moderation-detail__category {
  display: flex;
  align-items: center;
  min-height: 26px;
  font-size: 11px;
  color: var(--ps-color-muted);
}

.moderation-detail__title {
  display: flex;
  align-items: center;
  min-height: 32px;
  font-size: 17px;
  font-weight: 700;
  line-height: 1.5;
}

.moderation-detail__body {
  font-size: 13px;
  line-height: 1.7;
  color: var(--ps-color-muted);
  white-space: pre-wrap;
}

.moderation-detail__image-title {
  display: block;
  font-size: 14px;
  font-weight: 700;
  line-height: 24px;
}

.moderation-detail__action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 48px;
  padding: 8px 12px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.5;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.moderation-detail__action--danger {
  color: var(--ps-color-alert);
}

.moderation-detail__action::after {
  border: 0;
}

.moderation-detail__notice {
  padding: 8px 12px;
  margin: 10px 0;
  font-size: 13px;
  line-height: 18px;
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
  border-radius: 10px;
}
</style>
