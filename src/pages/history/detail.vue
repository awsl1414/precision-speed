<script setup lang="ts">
import type { HistoryDeleteStatus, SpeedHistoryRecord } from '../../features/history/index'
import type { IdentityPrompt } from '../../features/identity/index'
import type { PublicationConfirmationResult, RankingPublicationConfirmation } from '../../features/ranking/publication'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import HistoryPublicationSheet from '../../features/history/components/HistoryPublicationSheet.vue'
import HistoryStatus from '../../features/history/components/HistoryStatus.vue'
import { formatHistoryMetrics, formatHistoryTime, historyNetworkLabels } from '../../features/history/format'
import { historyPublication, rankingPublication, speedHistory, speedUnitPreference } from '../../features/history/runtime'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { goBack, selectTab } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

type Sheet = 'publish' | 'withdraw' | 'delete-check' | 'delete-withdraw' | 'delete-local'

const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const record = ref<SpeedHistoryRecord | null>(null)
const readFailed = ref(false)
const statusFailed = ref(false)
const snapshot = ref<ReturnType<typeof rankingPublication.getSnapshot> | null>(null)
const sheet = ref<Sheet | null>(null)
const prompt = ref<IdentityPrompt | null>(null)
const busy = ref(false)
const checking = ref(false)
const deleted = ref(false)
const deleteWithdrawalFailed = ref(false)
const feedback = ref('')

let id = ''
let revision = 0
let unloaded = false
let flow: RankingPublicationConfirmation | ReturnType<typeof historyPublication.createDeleteConfirmation> | undefined
let expiryTimer: ReturnType<typeof setTimeout> | undefined

const unsubscribe = cloudRuntime.identity.subscribe((state) => {
  prompt.value = flow?.prompt(state) ?? null
})

const details = computed(() => {
  const score = record.value
  if (!score) {
    return null
  }
  return {
    subtitle: `${formatHistoryTime(score.completedAt)} · ${historyNetworkLabels[score.networkType]}`,
    metrics: formatHistoryMetrics(score, unit.value),
  }
})

const publicationLabel = computed(() => {
  if (snapshot.value?.unknown) {
    return '待核对'
  }
  switch (snapshot.value?.publication.status) {
    case 'withdrawn': return '已撤回'
    case 'published': return '已公开'
    case 'expired': return '已过期'
    default:
      if (checking.value || statusFailed.value) {
        return checking.value ? '读取中' : '暂未读取'
      }
      return snapshot.value?.eligibility === 'invalid' ? '仅本机' : '未公开'
  }
})

const publicationNote = computed(() => {
  if (snapshot.value?.unknown) {
    return '上次公开操作的结果待核对。'
  }
  const state = snapshot.value?.publication
  if (state?.status === 'published') {
    return `公开至 ${formatHistoryTime(state.expiresAt)}`
  }
  if (state?.status === 'expired') {
    return `公开已于 ${formatHistoryTime(state.expiresAt)} 结束`
  }
  if (statusFailed.value) {
    return '暂未查到排行公开状态，可重试查询。'
  }
  switch (snapshot.value?.eligibility) {
    case 'invalid': return '这条记录仅供本机查看，无法对比或公开。'
    case 'expired': return '测速已满 168 小时，无法公开。'
    case 'invalid-time': return '测速完成时间无效，请检查设备时间。'
    case 'not-configured': return '排行服务暂不可用。'
    default: return ''
  }
})

const publishable = computed(() => snapshot.value?.eligibility === 'ready' && snapshot.value.publication.status !== 'published')
const needsStatusCheck = computed(() => statusFailed.value || snapshot.value?.unknown === true)
const showPublicationPeriod = computed(() => {
  const status = snapshot.value?.publication.status
  return !snapshot.value?.unknown && (status === 'published' || status === 'expired')
})
const canRetest = computed(() => {
  const eligibility = snapshot.value?.eligibility
  return !needsStatusCheck.value && snapshot.value?.publication.status !== 'expired'
    && (eligibility === 'invalid' || eligibility === 'expired' || eligibility === 'invalid-time')
})
const pairedRecoveryActions = computed(() => !publishable.value && !showPublicationPeriod.value && snapshot.value?.publication.status !== 'published'
  && (needsStatusCheck.value || canRetest.value))
const deleteAction = computed(() => {
  if (snapshot.value?.publication.status === 'published') {
    return { sheet: 'delete-withdraw', label: '删除并撤回' } as const
  }
  if (snapshot.value?.unknown || statusFailed.value) {
    return { sheet: 'delete-check', label: '核对后删除' } as const
  }
  return { sheet: 'delete-local', label: '删除记录' } as const
})
const sheetFeedback = computed(() => sheet.value === 'publish' && !publishable.value && !feedback.value
  ? publicationNote.value || '公开状态已更新，请关闭确认后查看。'
  : feedback.value)

function syncPublication() {
  clearTimeout(expiryTimer)
  const current = record.value && rankingPublication.getSnapshot(record.value)
  snapshot.value = current
  if (current) {
    const expires = current.expiresAtMs
    if (expires && expires > current.asOfMs) {
      expiryTimer = setTimeout(syncPublication, expires - current.asOfMs)
    }
  }
}

function closeSheet() {
  flow?.dispose()
  flow = undefined
  sheet.value = null
  feedback.value = ''
}

async function refresh() {
  const currentRevision = ++revision
  const found = id ? speedHistory.getRecord(id) : { status: 'ready', value: null } as const
  readFailed.value = found.status === 'read-failed'
  record.value = found.status === 'ready' ? found.value : null
  statusFailed.value = false
  syncPublication()
  const score = record.value
  if (!score) {
    checking.value = false
    closeSheet()
    return
  }

  checking.value = true
  if (snapshot.value?.eligibility === 'ready' || snapshot.value?.publication.status === 'published'
    || snapshot.value?.publication.status === 'withdrawn' || snapshot.value?.unknown) {
    await cloudRuntime.identity.refreshSession()
  }
  if (currentRevision !== revision) {
    return
  }
  const current = await speedHistory.getPublication(score)
  if (currentRevision === revision) {
    checking.value = false
    statusFailed.value = current.status === 'read-failed'
    syncPublication()
  }
}

onLoad((options) => {
  id = options?.id ?? ''
})

onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  if (!deleted.value && !busy.value) {
    void refresh()
  }
})

onResize(() => {
  layout.value = readWindowLayout()
})

onUnload(() => {
  unloaded = true
  revision++
  clearTimeout(expiryTimer)
  flow?.dispose()
  unsubscribe()
})

async function back() {
  try {
    await goBack('speed')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}

async function retest() {
  try {
    await selectTab('speed')
  }
  catch {
    wx.showToast({ title: '暂无法前往测速，请重试', icon: 'none' })
  }
}

function openSheet(next: Sheet) {
  if (!record.value || busy.value) {
    return
  }
  flow?.dispose()
  const action = next === 'publish' ? 'publish-score' : next === 'withdraw' ? 'withdraw-score' : null
  switch (next) {
    case 'delete-check':
      flow = historyPublication.createDeleteCheck(record.value)
      break
    case 'delete-withdraw':
      flow = historyPublication.createDeleteConfirmation(record.value)
      break
    default:
      flow = action ? rankingPublication.createConfirmation(record.value, action) : undefined
  }
  feedback.value = ''
  sheet.value = next
}

function showDeleteWithdrawalFailure() {
  closeSheet()
  deleteWithdrawalFailed.value = true
}

function login() {
  void flow?.login()
}

function cancelLogin() {
  flow?.cancelLogin()
}

function handlePublicationResult(result: PublicationConfirmationResult): void {
  switch (result.status) {
    case 'complete':
      closeSheet()
      return
    case 'cancelled':
      return
    case 'confirm-again':
      feedback.value = '已核对当前状态，请再次确认操作。'
      return
    case 'expired':
      feedback.value = '已到公开截止时间。'
      return
    case 'invalid':
      feedback.value = '这条成绩无法公开，请重新测速。'
      return
    case 'not-configured':
      feedback.value = '排行服务暂不可用，请稍后重试。'
      return
    case 'busy':
      feedback.value = '已有操作正在处理，请稍后重试。'
      return
    case 'unknown':
      feedback.value = '上次操作的结果待核对。请重试，系统会先查询公开状态。'
      return
    case 'failed': {
      const messages = {
        AUTH_REQUIRED: '登录已失效，请再次确认后登录。',
        INVALID_SCORE: '这条成绩未通过公开校验，请重新测速。',
        NOT_FOUND: '当前账号下暂未查到这条公开成绩。请用公开时的微信账号重试。',
        SCORE_EXPIRED: '已到公开截止时间。',
      } as Partial<Record<typeof result.error.code, string>>
      feedback.value = messages[result.error.code] ?? '暂时无法完成操作，已保留本机记录。请重试。'
    }
  }
}

async function handleDeletion(result: HistoryDeleteStatus) {
  switch (result) {
    case 'deleted':
      deleted.value = true
      closeSheet()
      await back()
      return
    case 'not-found':
      closeSheet()
      await refresh()
      return
    case 'withdraw-confirmation-required':
      openSheet('delete-withdraw')
      feedback.value = '记录仍处于公开期，请确认撤回并删除。'
      return
    case 'publication-read-failed':
      statusFailed.value = true
      openSheet('delete-check')
      feedback.value = '暂未核对公开状态，已保留本机记录。请重试。'
      return
    case 'busy':
      feedback.value = '已有操作正在处理，请稍后重试。'
      return
    case 'withdraw-failed':
      showDeleteWithdrawalFailure()
      return
    default:
      if (snapshot.value?.publication.status === 'withdrawn' || snapshot.value?.publication.status === 'expired') {
        openSheet('delete-local')
        feedback.value = '已核对公开状态。本机记录暂未删除，请重试。'
        return
      }
      feedback.value = '本机记录暂未删除，请重试。'
  }
}

async function confirm() {
  const score = record.value
  const current = sheet.value
  if (!score || !current || busy.value) {
    return
  }
  const existing = speedHistory.getRecord(score.id)
  if (existing.status === 'ready' && !existing.value) {
    closeSheet()
    await refresh()
    return
  }
  if (existing.status === 'read-failed' && current !== 'delete-withdraw') {
    feedback.value = '暂未读取本机记录，请重试。'
    return
  }
  busy.value = true
  feedback.value = ''
  let result: PublicationConfirmationResult | undefined
  let deletion: HistoryDeleteStatus | undefined
  try {
    if (current === 'delete-local') {
      deletion = await speedHistory.deleteRecord(score.id, 'local')
    }
    else if (flow) {
      if ('confirmDelete' in flow) {
        const outcome = await flow.confirmDelete()
        result = outcome.result
        deletion = outcome.deletion
      }
      else {
        result = await flow.confirm()
      }
    }
  }
  finally {
    busy.value = false
  }

  if (unloaded) {
    return
  }
  syncPublication()
  if (deletion) {
    await handleDeletion(deletion)
  }
  else if (current === 'delete-check' && result?.status === 'complete') {
    statusFailed.value = false
    openSheet(deleteAction.value.sheet)
  }
  else if (current === 'delete-withdraw' && result?.status === 'confirm-again'
    && (snapshot.value?.publication.status === 'withdrawn' || snapshot.value?.publication.status === 'expired')) {
    statusFailed.value = false
    openSheet('delete-local')
    feedback.value = '公开状态已更新，请再次确认删除。'
  }
  else if (current === 'delete-withdraw' && result?.status === 'failed' && result.error.code !== 'AUTH_REQUIRED') {
    showDeleteWithdrawalFailure()
  }
  else if (result) {
    handlePublicationResult(result)
  }
}
</script>

<template>
  <view class="ps-theme history-detail">
    <view class="history-detail__body" :aria-hidden="sheet !== null">
      <AppHeader title="记录详情" :layout="layout" show-back @back="back">
        <template #subtitle>
          <text v-if="details && !deleted && !deleteWithdrawalFailed" class="history-detail__subtitle">
            {{ details.subtitle }}
          </text>
        </template>
      </AppHeader>

      <scroll-view class="history-detail__scroll" scroll-y enhanced :show-scrollbar="false">
        <view class="history-detail__content" :style="{ paddingBottom: `calc(20px + ${layout.bottomInset}px)` }">
          <view v-if="deleted" class="history-detail__status">
            <HistoryStatus
              kind="empty"
              title="已删除记录"
              description="这条记录已从本机测速历史中移除。"
              action="返回"
              @action="back"
            />
          </view>
          <view v-else-if="readFailed">
            <HistoryStatus
              kind="error"
              title="暂未读取记录"
              description="请重试读取本机测速记录。"
              action="重试"
              @action="refresh"
            />
          </view>
          <view v-else-if="details && deleteWithdrawalFailed" class="history-detail__status">
            <HistoryStatus
              kind="retry-delete"
              title="暂未撤回成绩"
              description="保留了本机记录。请检查网络后重试。"
              action="重试删除"
              :action-disabled="checking || busy"
              @action="openSheet(deleteAction.sheet)"
            />
          </view>
          <view v-else-if="details">
            <view class="history-detail__metrics">
              <SpeedMetrics
                :download="details.metrics.download"
                :upload="details.metrics.upload"
                :latency="details.metrics.latency"
              />
            </view>
            <view class="history-detail__publication">
              <view class="history-detail__publication-row">
                <text class="history-detail__label">排行公开状态</text>
                <text class="history-detail__value" aria-live="polite">{{ publicationLabel }}</text>
              </view>
              <text v-if="publicationNote && !showPublicationPeriod" class="history-detail__publication-note">{{ publicationNote }}</text>
            </view>
            <text v-if="showPublicationPeriod" class="history-detail__publication-period">{{ publicationNote }}</text>
            <view class="history-detail__actions" :class="{ 'history-detail__actions--paired': pairedRecoveryActions }">
              <button
                v-if="needsStatusCheck"
                class="history-detail__action history-detail__action--recovery"
                :disabled="checking"
                @tap="refresh"
              >
                重试查询
              </button>
              <button
                v-if="snapshot?.publication.status === 'published'"
                class="history-detail__action"
                :disabled="checking"
                @tap="openSheet('withdraw')"
              >
                撤回公开成绩
              </button>
              <button
                v-else-if="publishable"
                class="history-detail__action history-detail__action--primary"
                :disabled="checking"
                @tap="openSheet('publish')"
              >
                {{ snapshot?.unknown ? '重试公开' : '公开成绩' }}
              </button>
              <button v-else-if="canRetest" class="history-detail__action history-detail__action--recovery" @tap="retest">
                重新测速
              </button>
              <button
                class="history-detail__action history-detail__action--danger"
                :disabled="checking"
                @tap="openSheet(deleteAction.sheet)"
              >
                {{ deleteAction.label }}
              </button>
            </view>
          </view>
          <view v-else class="history-detail__status">
            <HistoryStatus
              kind="empty"
              title="记录已不存在"
              description="返回后可查看其他测速记录。"
              action="返回"
              @action="back"
            />
          </view>
        </view>
      </scroll-view>
    </view>

    <HistoryPublicationSheet
      v-if="sheet"
      :action="sheet"
      :preview="snapshot?.preview ?? null"
      :unit="unit"
      :bottom-inset="layout.bottomInset"
      :busy="busy"
      :covered="prompt !== null"
      :feedback="sheetFeedback"
      :can-publish="publishable"
      @close="closeSheet"
      @confirm="confirm"
    />
    <IdentityLogin v-if="prompt" :prompt="prompt" @login="login" @cancel="cancelLogin" />
  </view>
</template>

<json>
{
  "navigationBarTitleText": "记录详情",
  "disableScroll": true
}
</json>

<style scoped>
.history-detail__body {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.history-detail__subtitle {
  display: block;
  padding: 17px 0 0;
  overflow-wrap: anywhere;
}

.history-detail__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.history-detail__content {
  padding: 18px var(--ps-page-gutter) 0;
}

.history-detail__status {
  margin-top: 92px;
}

.history-detail__metrics {
  box-sizing: border-box;
  display: grid;
  align-items: center;
  min-height: 116px;
  padding: 10px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.history-detail__publication {
  padding: 0 14px;
  margin-top: 18px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-detail__publication-row {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  min-height: 46px;
  font-size: 14px;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.history-detail__label {
  font-weight: 600;
}

.history-detail__value,
.history-detail__publication-note {
  min-width: 0;
  font-size: 13px;
  color: var(--ps-color-muted);
}

.history-detail__publication-period {
  display: block;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.history-detail__value {
  text-align: right;
}

.history-detail__publication-note {
  display: block;
  padding-bottom: 16px;
  line-height: 24px;
  overflow-wrap: anywhere;
}

.history-detail__actions {
  display: flex;
  flex-direction: column;
  gap: 22px;
  margin-top: 17px;
}

.history-detail__publication-period + .history-detail__actions {
  margin-top: 14px;
}

.history-detail__actions--paired {
  flex-flow: row wrap;
  gap: 12px;
}

.history-detail__actions--paired .history-detail__action {
  flex: 1 1 120px;
  min-width: 0;
}

.history-detail__action {
  box-sizing: border-box;
  width: 100%;
  min-height: 45px;
  padding: 10px 14px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.history-detail__action::after {
  border: 0;
}

.history-detail__action--primary {
  color: var(--ps-color-on-primary);
  background: var(--ps-color-primary);
  border-color: var(--ps-color-primary);
}

.history-detail__action--danger {
  color: var(--ps-color-alert);
}

.history-detail__action--recovery {
  min-height: 44px;
  font-size: 13px;
}

.history-detail__action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
