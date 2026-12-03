<script setup lang="ts">
import type { OwnResultsFailure } from '../../features/history/hub-results-contract'
import type { HistoryDeleteStatus, SpeedHistoryRecord } from '../../features/history/index'
import type { HistoryOwnResultView, PendingReceipt, PublicationReview } from '../../features/history/publication'
import { computed, onLoad, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import SpeedMetrics from '../../components/SpeedMetrics.vue'
import HistoryPublicationSheet from '../../features/history/components/HistoryPublicationSheet.vue'
import HistoryStatus from '../../features/history/components/HistoryStatus.vue'
import { formatHistoryMetrics, formatHistoryTime, formatOwnResultMetrics, historyNetworkLabels, publicationStateLabels } from '../../features/history/format'
import { publicationActions } from '../../features/history/publication'
import { historyPublication, hubHistoryResults, speedHistory, speedUnitPreference } from '../../features/history/runtime'
import { goBack } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

type Sheet = 'publish' | 'withdraw' | 'delete-remote' | 'delete-local' | 'claim' | 'receipt' | 'check-delete'
type RemoteStatus = 'unavailable' | 'loading' | 'ready' | 'failed' | 'not-found' | 'deleted'

export interface HistorySheetPreview {
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
  readonly publicationExpiresAtMs: number
  readonly retainedUntilMs: number
}

const layout = ref(readWindowLayout())
const unit = ref(speedUnitPreference.getUnit())
const mode = ref<'local' | 'remote'>('local')
const record = ref<SpeedHistoryRecord | null>(null)
const readFailed = ref(false)
const localDeleted = ref(false)
const remote = ref<HistoryOwnResultView | null>(null)
const remoteStatus = ref<RemoteStatus>('loading')
const sheet = ref<Sheet | null>(null)
const review = ref<PublicationReview | null>(null)
const pending = ref<PendingReceipt | undefined>(undefined)
const feedback = ref('')
const busy = ref(false)
// 上次公开动作仍未决时状态只能是「待核对」，也不提供新的写动作。
const pendingCheck = computed(() => pending.value !== undefined)
let afterCheck = false

let recordId = ''
let resultId = ''
let remoteRevision = 0
let unloaded = false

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

const remoteDetails = computed(() => {
  const current = remote.value
  if (!current) {
    return null
  }
  return {
    subtitle: formatHistoryTime(current.completedAtMs),
    metrics: formatOwnResultMetrics(current.summary, unit.value),
  }
})

const remoteLabel = computed(() => {
  const current = remote.value
  if (!current) {
    switch (remoteStatus.value) {
      case 'unavailable': return '远端暂不可用'
      case 'not-found': return '未查到'
      case 'failed': return '暂未读取'
      default: return '读取中'
    }
  }
  // 上次动作的结果仍未决时，不把当前读到的状态当成最终事实。
  return pendingCheck.value ? '待核对' : publicationStateLabels[current.publication.state]
})

// 过期、待核对和未知结果都按原状态显示，不把本机记录当作远端事实。
const remoteNote = computed(() => {
  const current = remote.value
  if (remoteStatus.value === 'unavailable') {
    return '远端暂不可用。本机历史照常可用；本机记录与远端成绩分别管理。'
  }
  if (remoteStatus.value === 'not-found') {
    return '当前账号下未查到这条成绩。是否已删除、已到期或不属于当前账号，不能仅凭这次查询判断。'
  }
  if (remoteStatus.value === 'failed') {
    return '暂时未能读取远端成绩，请重试。'
  }
  if (!current) {
    return ''
  }
  if (pendingCheck.value) {
    return '上次公开操作的结果待核对。'
  }
  const expires = formatHistoryTime(current.expiresAtMs)
  switch (current.publication.state) {
    case 'published':
      return `公开至 ${expires}。撤回只影响近期记录与比较样本，社区帖子独立。`
    case 'withdrawn': return `已于 ${expires} 前撤回公开。`
    case 'expired': return `公开已于 ${expires} 结束。`
    default: return `上榜截止 ${expires}（测速完成起 168 小时，撤回后再次公开不延长）。`
  }
})

const actions = computed(() => {
  const current = remote.value
  if (!current || remoteStatus.value !== 'ready') {
    return { publish: false, withdraw: false, claim: false, remove: false, receipt: false }
  }
  return publicationActions(current, { pending: pending.value !== undefined, now: Date.now() })
})

const sheetPreview = computed<HistorySheetPreview | null>(() => {
  const current = remote.value
  const reviewed = review.value
  if (sheet.value === 'delete-local') {
    return details.value && record.value
      ? {
          completedAtMs: record.value.completedAt,
          downloadBps: record.value.downloadMbps * 1_000_000,
          uploadBps: record.value.uploadMbps * 1_000_000,
          latencyMs: record.value.latencyMs,
          publicationExpiresAtMs: 0,
          retainedUntilMs: 0,
        }
      : null
  }
  if (!reviewed) {
    return null
  }
  switch (reviewed.kind) {
    case 'publish-review': {
      const item = reviewed.publicItem
      return {
        completedAtMs: item.completedAtMs,
        downloadBps: item.downloadBps,
        uploadBps: item.uploadBps,
        latencyMs: item.latencyMs,
        publicationExpiresAtMs: item.expiresAtMs,
        retainedUntilMs: 0,
      }
    }
    case 'withdraw-review':
      return current
        ? {
            completedAtMs: current.completedAtMs,
            downloadBps: current.summary.downloadBps,
            uploadBps: current.summary.uploadBps,
            latencyMs: current.summary.latencyMs,
            publicationExpiresAtMs: reviewed.expiresAtMs,
            retainedUntilMs: 0,
          }
        : null
    case 'delete-review':
      return current
        ? {
            completedAtMs: current.completedAtMs,
            downloadBps: current.summary.downloadBps,
            uploadBps: current.summary.uploadBps,
            latencyMs: current.summary.latencyMs,
            publicationExpiresAtMs: 0,
            retainedUntilMs: reviewed.retainedUntilMs,
          }
        : null
    case 'claim-review':
      return {
        completedAtMs: reviewed.summary.completedAtMs,
        downloadBps: reviewed.summary.downloadBps,
        uploadBps: reviewed.summary.uploadBps,
        latencyMs: reviewed.summary.latencyMs,
        publicationExpiresAtMs: reviewed.expiresAtMs,
        retainedUntilMs: reviewed.retainedUntilMs,
      }
  }
})

function closeSheet() {
  sheet.value = null
  review.value = null
  feedback.value = ''
}

function resetRemote() {
  remoteRevision++
  remote.value = null
  remoteStatus.value = 'loading'
  pending.value = undefined
}

function refreshLocal() {
  const found = recordId ? speedHistory.getRecord(recordId) : { status: 'ready', value: null } as const
  readFailed.value = found.status === 'read-failed'
  record.value = found.status === 'ready' ? found.value : null
}

function message(error: OwnResultsFailure): string {
  switch (error.code) {
    case 'UNAVAILABLE': return '远端暂不可用，已保留当前状态。'
    case 'RATE_LIMITED': return `请求过于频繁，请 ${error.retryAfterSeconds ?? 1} 秒后再试。`
    case 'AUTH_REQUIRED': return '当前登录状态需要重新确认，请回到本页重新核对后再试。'
    // Hub 部署的受理范围（`leaderboard_enabled` / `comparison_enabled` 关闭时 403）：
    // 是这份部署不接收，而不是客户端有功能开关，也不代表以后没有这个能力。
    case 'LEADERBOARD_DISABLED': return '当前服务不接收上榜，成绩仍保留在本人远端记录中。'
    case 'COMPARISON_DISABLED': return '当前服务不接收匿名比较。'
    case 'NOT_FOUND': return '当前账号下未查到这条成绩。未知不等于不存在，请核对后重试。'
    case 'CONFLICT': return '远端版本已变化，请重新预览后再确认。'
    case 'INVALID': return '这次确认未通过预览核对，请重新预览后再确认。'
    case 'PROTOCOL': return '远端响应无法严格校验，已保留当前状态。'
    // 远端能力未交付，等多久也不会变；不要说成「稍后重试」。
    case 'NOT_IMPLEMENTED': return '远端尚未提供该能力，本次操作未生效。'
    case 'SESSION_CHANGED': return '账号或部署已切换，本次确认已丢弃。'
    case 'CANCELLED': return '操作已取消。'
  }
}
function showFeedback(value: string) {
  feedback.value = value
}
function handleAction(result: { ok: boolean, error?: OwnResultsFailure }, action: Sheet) {
  if (unloaded) {
    return
  }
  pending.value = historyPublication.pendingReceipt(resultId)
  if (result.ok) {
    closeSheet()
    showFeedback(action === 'claim' ? '已认领到当前账号，正在刷新远端状态。' : '远端状态已更新。')
    refreshRemote()
    return
  }
  const error = result.error as OwnResultsFailure
  if (pending.value) {
    feedback.value = `${message(error)} 结果待核对，可按原动作与原键查询回执。`
    return
  }
  feedback.value = message(error)
  if (error.code === 'NOT_FOUND') {
    remoteStatus.value = 'not-found'
    remote.value = null
    closeSheet()
  }
}
function handleLocalDeletion(status: HistoryDeleteStatus) {
  if (status === 'deleted' || status === 'not-found') {
    localDeleted.value = true
    closeSheet()
    return
  }
  feedback.value = status === 'busy' ? '已有操作正在处理，请稍后重试。' : '本机记录暂未删除，请重试。'
}

function refreshRemote() {
  const current = ++remoteRevision
  if (!hubHistoryResults.available()) {
    remote.value = null
    remoteStatus.value = 'unavailable'
    pending.value = undefined
    return
  }
  if (!remote.value) {
    remoteStatus.value = 'loading'
  }
  feedback.value = ''
  const task = historyPublication.read(resultId)
  void task.result.then((result) => {
    if (unloaded || current !== remoteRevision) {
      return
    }
    if (!result.ok) {
      if (remote.value && (result.error.code === 'UNAVAILABLE' || result.error.code === 'PROTOCOL')) {
        feedback.value = message(result.error)
        return
      }
      remote.value = null
      remoteStatus.value = result.error.code === 'NOT_FOUND' ? 'not-found' : 'failed'
      pending.value = undefined
      return
    }
    remote.value = result.value
    remoteStatus.value = 'ready'
    pending.value = historyPublication.pendingReceipt(resultId)
  })
}

function refresh() {
  if (mode.value === 'remote') {
    refreshRemote()
    return
  }
  refreshLocal()
}

async function openSheet(next: Sheet) {
  if (busy.value) {
    return
  }
  feedback.value = ''
  review.value = null
  if (next === 'delete-local' || next === 'receipt' || next === 'check-delete') {
    sheet.value = next
    return
  }
  busy.value = true
  let task
  try {
    task = next === 'publish'
      ? historyPublication.preparePublish(resultId)
      : next === 'withdraw'
        ? historyPublication.prepareWithdraw(resultId)
        : next === 'claim'
          ? historyPublication.prepareClaim(resultId)
          : historyPublication.prepareRemove(resultId)
    const result = await task.result
    if (unloaded) {
      return
    }
    if (!result.ok) {
      feedback.value = message(result.error)
      if (result.error.code === 'NOT_FOUND') {
        remoteStatus.value = 'not-found'
      }
      return
    }
    review.value = result.value
    sheet.value = next
  }
  finally {
    busy.value = false
  }
}

async function confirm() {
  const current = sheet.value
  if (!current || busy.value) {
    return
  }
  busy.value = true
  feedback.value = ''
  try {
    if (current === 'delete-local') {
      const status: HistoryDeleteStatus = await speedHistory.deleteRecord(recordId, 'local')
      handleLocalDeletion(status)
      return
    }
    if (current === 'receipt') {
      const result = await historyPublication.checkReceipt(resultId).result
      if (unloaded) {
        return
      }
      if (!result.ok) {
        feedback.value = result.error.code === 'INVALID' ? '没有可核对的原动作。' : message(result.error)
        return
      }
      if (result.value.outcome === 'unresolved') {
        feedback.value = '原动作仍未确认。未决不代表没有提交，请稍后再核对。'
        return
      }
      pending.value = historyPublication.pendingReceipt(resultId)
      closeSheet()
      showFeedback('原动作已确认生效，正在刷新远端状态。')
      refreshRemote()
      return
    }
    // 「核对后删除」先按原动作原键核对上次公开动作；未决时保持待核对，不清空事实。
    if (current === 'check-delete') {
      const result = await historyPublication.checkReceipt(resultId).result
      if (unloaded) {
        return
      }
      if (!result.ok) {
        feedback.value = result.error.code === 'INVALID' ? '没有可核对的原动作。' : message(result.error)
        return
      }
      if (result.value.outcome === 'unresolved') {
        feedback.value = '原动作仍未确认。未决不代表没有提交，请稍后再核对。'
        return
      }
      pending.value = historyPublication.pendingReceipt(resultId)
      refreshRemote()
      closeSheet()
      showFeedback('原动作已确认生效，请确认删除范围。')
      afterCheck = true
      return
    }
    const reviewed = review.value
    if (!reviewed) {
      feedback.value = '请先预览并确认当前状态。'
      return
    }
    if (current === 'publish' && reviewed.kind === 'publish-review') {
      const result = await historyPublication.publish(reviewed).result
      handleAction(result, 'publish')
      return
    }
    if (current === 'withdraw' && reviewed.kind === 'withdraw-review') {
      const result = await historyPublication.withdraw(reviewed).result
      handleAction(result, 'withdraw')
      return
    }
    if (current === 'claim' && reviewed.kind === 'claim-review') {
      const result = await historyPublication.claim(reviewed).result
      handleAction(result, 'claim')
      return
    }
    if (current === 'delete-remote' && reviewed.kind === 'delete-review') {
      const result = await historyPublication.remove(reviewed).result
      if (unloaded) {
        return
      }
      if (result.ok) {
        closeSheet()
        remote.value = null
        remoteStatus.value = 'deleted'
        return
      }
      handleAction(result, 'delete-remote')
    }
  }
  finally {
    busy.value = false
    // 核对通过后再开删除确认；删除目标仍由用户再次确认。
    if (afterCheck) {
      afterCheck = false
      void openSheet('delete-remote')
    }
  }
}

onLoad((options) => {
  const candidate = typeof options?.resultId === 'string' ? options.resultId : ''
  if (candidate) {
    mode.value = 'remote'
    resultId = candidate
    return
  }
  mode.value = 'local'
  recordId = typeof options?.id === 'string' ? options.id : ''
})

onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  if (!busy.value && !localDeleted.value && remoteStatus.value !== 'deleted') {
    refresh()
  }
})

onResize(() => {
  layout.value = readWindowLayout()
})

const unsubscribe = hubHistoryResults.onChange(() => {
  if (mode.value !== 'remote') {
    return
  }
  resetRemote()
  refreshRemote()
})

onUnload(() => {
  unloaded = true
  remoteRevision++
  unsubscribe()
})

// 详情由历史列表打开；栈深不足时回到测速页，而不是臆造一条列表页。
async function back() {
  try {
    await goBack('speed')
  }
  catch {
    wx.showToast({ title: '暂无法返回，请重试', icon: 'none' })
  }
}
</script>

<template>
  <view class="ps-theme history-detail">
    <view class="history-detail__body" :aria-hidden="sheet !== null">
      <AppHeader title="记录详情" :layout="layout" show-back @back="back">
        <template #subtitle>
          <text v-if="mode === 'local' && details && !localDeleted" class="history-detail__subtitle">
            {{ details.subtitle }}
          </text>
          <text v-else-if="mode === 'remote' && remoteDetails" class="history-detail__subtitle">
            {{ remoteDetails.subtitle }}
          </text>
        </template>
      </AppHeader>

      <scroll-view class="history-detail__scroll" scroll-y enhanced :show-scrollbar="false">
        <view class="history-detail__content" :style="{ paddingBottom: `calc(20px + ${layout.bottomInset}px)` }">
          <template v-if="mode === 'local'">
            <view v-if="localDeleted" class="history-detail__status">
              <HistoryStatus
                kind="empty"
                title="已删除本机记录"
                description="只从这台设备的测速历史移除，未发出远端请求，也不代表远端上榜成绩已撤回。"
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
                  <text class="history-detail__value" aria-live="polite">仅本机</text>
                </view>
                <text class="history-detail__publication-note">
                  本机记录不是远端本人成绩，不参与远端上榜、撤回或删除。远端成绩在历史列表单独读取。
                </text>
              </view>
              <view class="history-detail__actions">
                <button class="history-detail__action history-detail__action--danger" @tap="openSheet('delete-local')">
                  删除本机记录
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
          </template>

          <template v-else>
            <view v-if="remoteStatus === 'deleted'" class="history-detail__status">
              <HistoryStatus
                kind="empty"
                title="已删除远端成绩"
                description="这条成绩已退出私存读取、排行榜和对比。本机历史与已发布的社区帖子不受影响。"
                action="返回列表"
                @action="back"
              />
            </view>
            <view v-else-if="remoteStatus === 'unavailable' || remoteStatus === 'not-found' || remoteStatus === 'failed'">
              <view class="history-detail__publication">
                <view class="history-detail__publication-row">
                  <text class="history-detail__label">远端本人成绩</text>
                  <text class="history-detail__value" aria-live="polite">{{ remoteLabel }}</text>
                </view>
                <text class="history-detail__publication-note">{{ remoteNote }}</text>
              </view>
              <view class="history-detail__actions">
                <button class="history-detail__action" :disabled="busy" @tap="refreshRemote">
                  重试读取
                </button>
                <button class="history-detail__action" @tap="back">
                  返回历史列表
                </button>
              </view>
            </view>
            <view v-else-if="remoteDetails">
              <view class="history-detail__metrics">
                <SpeedMetrics
                  :download="remoteDetails.metrics.download"
                  :upload="remoteDetails.metrics.upload"
                  :latency="remoteDetails.metrics.latency"
                />
              </view>
              <view class="history-detail__publication">
                <view class="history-detail__publication-row">
                  <text class="history-detail__label">排行公开状态</text>
                  <text class="history-detail__value" aria-live="polite">{{ remoteLabel }}</text>
                </view>
                <text v-if="feedback" class="history-detail__publication-note" aria-live="polite">{{ feedback }}</text>
              </view>
              <text class="history-detail__publication-period">{{ remoteNote }}</text>
              <view class="history-detail__actions">
                <template v-if="pendingCheck">
                  <button
                    class="history-detail__action history-detail__action--danger"
                    :disabled="busy"
                    @tap="openSheet('check-delete')"
                  >
                    核对后删除
                  </button>
                  <button
                    class="history-detail__action history-detail__action--recovery"
                    :disabled="busy"
                    @tap="openSheet('receipt')"
                  >
                    重试查询
                  </button>
                  <button class="history-detail__action" @tap="back">
                    返回历史列表
                  </button>
                </template>
                <template v-else>
                  <button
                    v-if="actions.receipt"
                    class="history-detail__action history-detail__action--recovery"
                    :disabled="busy"
                    @tap="openSheet('receipt')"
                  >
                    核对上次操作
                  </button>
                  <button
                    v-if="actions.withdraw"
                    class="history-detail__action"
                    :disabled="busy"
                    @tap="openSheet('withdraw')"
                  >
                    撤回上榜成绩
                  </button>
                  <button
                    v-else-if="actions.publish"
                    class="history-detail__action history-detail__action--primary"
                    :disabled="busy"
                    @tap="openSheet('publish')"
                  >
                    预览并上榜
                  </button>
                  <button
                    v-if="actions.claim"
                    class="history-detail__action history-detail__action--recovery"
                    :disabled="busy"
                    @tap="openSheet('claim')"
                  >
                    认领到当前账号
                  </button>
                  <button
                    v-if="actions.remove"
                    class="history-detail__action history-detail__action--danger"
                    :disabled="busy"
                    @tap="openSheet('delete-remote')"
                  >
                    删除远端成绩
                  </button>
                  <button class="history-detail__action" @tap="back">
                    返回历史列表
                  </button>
                </template>
              </view>
            </view>
            <view v-else class="history-detail__status">
              <HistoryStatus
                kind="error"
                title="暂未读取远端成绩"
                description="请重试读取。"
                action="重试"
                @action="refreshRemote"
              />
            </view>
          </template>
        </view>
      </scroll-view>
    </view>

    <HistoryPublicationSheet
      v-if="sheet"
      :action="sheet"
      :preview="sheetPreview"
      :unit="unit"
      :bottom-inset="layout.bottomInset"
      :busy="busy"
      :covered="false"
      :feedback="feedback"
      @close="closeSheet"
      @confirm="confirm"
    />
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

.history-detail__action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 45px;
  padding: 10px 14px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 22px;
  color: var(--ps-color-accent);
  text-align: center;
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
