<script setup lang="ts">
import type { SpeedUnit } from '../../features/speed-units'
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import HistoryPublicationSheet from '../../features/history/components/HistoryPublicationSheet.vue'
import { formatHistoryTime } from '../../features/history/format'
import { speedHistory, speedUnitPreference } from '../../features/history/runtime'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { formatNetworkSummary, initialNetworkDetails } from '../../features/network-info'
import { RANKING_WINDOW_MS } from '../../features/ranking/index.ts'
import { toResultComparison } from '../../features/ranking/presentation.ts'
import { rankingRuntime } from '../../features/ranking/ranking-runtime.ts'
import { rankingPublication } from '../../features/ranking/ranking-services.ts'
import { useRankingConfirmation } from '../../features/ranking/use-confirmation.ts'
import SpeedTestCard from '../../features/speed-test/ui/SpeedTestCard.vue'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime'
import { openPage, syncTabBar } from '../../platform/wechat/navigation'
import { networkInformation } from '../../platform/wechat/network'
import { speedTestHome } from '../../platform/wechat/speed-test-runtime'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '精准测速', disableScroll: true })

const units: readonly SpeedUnit[] = ['Mbps', 'MB/s']
const unitDescriptions: Record<SpeedUnit, string> = { 'Mbps': '兆比特每秒', 'MB/s': '兆字节每秒' }
const layout = ref(readWindowLayout())
const home = shallowRef(speedTestHome.getSnapshot())
const pageVisible = ref(false)
const network = shallowRef(initialNetworkDetails.summary)
const unit = ref(speedUnitPreference.getUnit())
const unitPickerOpen = ref(false)
const displayedHome = computed(() => home.value.display ?? home.value)
const homeState = computed(() => displayedHome.value.state)
const result = computed(() => homeState.value.status === 'succeeded' ? homeState.value.result : undefined)
const resultRanking = rankingRuntime.createResultState(() => result.value)
const resultComparison = shallowRef(resultRanking.getSnapshot().comparison)
const publication = shallowRef<ReturnType<typeof rankingPublication.getSnapshot> | undefined>(undefined)
const publishFailedRound = ref<string>()
const confirmation = useRankingConfirmation()
const { action, prompt, busy, feedback, blocked } = confirmation
const animateStartRing = computed(() => pageVisible.value && !unitPickerOpen.value && !action.value && home.value.state.status === 'idle')
let comparedRound: string | undefined
let publicationGeneration = 0
let expiryTimer: ReturnType<typeof setTimeout> | undefined

const publicationAction = computed<'publish' | 'withdraw' | undefined>(() => {
  const state = publication.value
  if (state?.publication.status === 'published') {
    return 'withdraw'
  }
  return state?.eligibility === 'ready' ? 'publish' : undefined
})
const retryPublication = computed(() => publishFailedRound.value !== undefined && publishFailedRound.value === result.value?.id)
const publicationNote = computed(() => {
  const state = publication.value
  if (state?.unknown) {
    return '上次公开操作的结果待核对。'
  }
  switch (state?.publication.status) {
    case 'published': return `已公开至 ${formatHistoryTime(state.publication.expiresAt)} · 可在排行查看`
    case 'withdrawn': return '已撤回公开成绩。'
    case 'expired': return `公开已于 ${formatHistoryTime(state.publication.expiresAt)} 结束`
    default:
      if (retryPublication.value) {
        return displayedHome.value.resultFeedback?.history === 'saved' ? '公开失败，本次成绩已保存。' : '公开失败，请重试。'
      }
      return ''
  }
})

const comparisonEligibility = computed(() => {
  const state = resultComparison.value
  const record = result.value
  if (!record) {
    return undefined
  }
  if (state.status === 'empty' || state.status === 'idle') {
    return rankingRuntime.resultEligibility(record)
  }
  return 'eligible'
})
const resultFeedback = computed(() => {
  const record = result.value
  if (!record) {
    return undefined
  }
  return {
    ...displayedHome.value.resultFeedback,
    roundId: record.id,
    comparison: toResultComparison(resultComparison.value, record.id),
    canOpenPublicPreview: !!publicationAction.value,
    publicationAction: publicationAction.value,
  }
})
let stopUpdates: (() => void) | undefined
let navigating = false

const summary = computed(() => formatNetworkSummary(network.value))
const connectionType = computed(() => {
  const { connection } = network.value
  return connection.status === 'available' ? connection.value : 'unknown'
})
const networkIcon = computed(() => connectionType.value === 'wifi' || connectionType.value === 'unknown'
  ? '/features/network-info/wifi.png'
  : '/features/network-info/signal-high.png')
const speedStatus = computed(() => homeState.value.status)
const hasResult = computed(() => speedStatus.value === 'succeeded')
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
} = useInlineAdPlacement('speedTest', '.speed-home__scroll', () => [
  speedStatus.value,
  resultFeedback.value,
  comparisonEligibility.value,
  publicationNote.value,
  summary.value,
])

function disconnectPage() {
  pageVisible.value = false
  stopUpdates?.()
  stopUpdates = undefined
  unitPickerOpen.value = false
  confirmation.close()
  publicationGeneration++
  clearTimeout(expiryTimer)
}

function syncPublication() {
  clearTimeout(expiryTimer)
  const record = result.value
  const state = record ? rankingPublication.getSnapshot(record) : undefined
  publication.value = state
  if (state?.expiresAtMs !== undefined && state.expiresAtMs > state.asOfMs) {
    expiryTimer = setTimeout(syncPublication, Math.min(state.expiresAtMs - state.asOfMs, RANKING_WINDOW_MS))
  }
}

async function refreshPublication() {
  const generation = ++publicationGeneration
  syncPublication()
  const record = result.value
  const state = publication.value
  if (!record || !(state?.eligibility === 'ready' || state?.publication.status === 'published'
    || state?.publication.status === 'withdrawn' || state?.unknown)) {
    return
  }
  await cloudRuntime.identity.refreshSession()
  if (generation !== publicationGeneration) {
    return
  }
  if (cloudRuntime.identity.currentCredential()) {
    try {
      await rankingPublication.read(record)
    }
    catch {}
  }
  if (generation === publicationGeneration) {
    syncPublication()
  }
}

function closePublication() {
  confirmation.close()
  syncTabBar()
}

function updateResult() {
  const round = result.value?.id
  if (round !== comparedRound) {
    publishFailedRound.value = undefined
    comparedRound = round
    if (action.value) {
      closePublication()
    }
    void resultRanking.refreshComparison()
    void refreshPublication()
  }
}

onShow(() => {
  disconnectPage()
  layout.value = readWindowLayout()
  syncTabBar()
  home.value = speedTestHome.getSnapshot()
  unit.value = speedUnitPreference.getUnit()
  const stopRanking = resultRanking.subscribe((snapshot) => {
    resultComparison.value = snapshot.comparison
    syncPublication()
  })
  const stopHome = speedTestHome.subscribe((snapshot) => {
    home.value = snapshot
    updateResult()
  })
  if (result.value?.id === comparedRound) {
    void refreshPublication()
  }
  else {
    updateResult()
  }
  const stopNetwork = networkInformation.subscribeSummary(snapshot => network.value = snapshot)
  const stopUnit = speedUnitPreference.subscribe(() => unit.value = speedUnitPreference.getUnit())
  stopUpdates = () => {
    stopHome()
    stopNetwork()
    stopUnit()
    stopRanking()
  }
  pageVisible.value = true
})
onHide(disconnectPage)
onUnload(disconnectPage)
onResize(() => layout.value = readWindowLayout())

function retryComparison(roundId: string) {
  if (result.value?.id === roundId && home.value.state.status !== 'running' && !unitPickerOpen.value && !action.value) {
    void resultRanking.refreshComparison()
  }
}

function openPublicPreview(roundId: string) {
  const record = result.value
  if (record?.id !== roundId || home.value.state.status === 'running' || unitPickerOpen.value || action.value) {
    return
  }
  syncPublication()
  const next = publicationAction.value
  if (next) {
    const stored = speedHistory.getRecord(record.id)
    const resultSaved = stored.status === 'ready' && !!stored.value
    confirmation.open(next, rankingPublication.createConfirmation(record, next === 'publish' ? 'publish-score' : 'withdraw-score', { resultSaved }))
    syncTabBar(true)
  }
}

async function confirmPublication() {
  const publishedRound = action.value === 'publish' ? result.value?.id : undefined
  const outcome = await confirmation.confirm()
  if (outcome) {
    if (publishedRound && publishedRound === result.value?.id) {
      if (outcome.status === 'failed') {
        publishFailedRound.value = publishedRound
      }
      else if (outcome.status === 'complete') {
        publishFailedRound.value = undefined
      }
    }
    syncPublication()
    if (outcome.status === 'complete') {
      syncTabBar()
    }
  }
}

function start() {
  if (!unitPickerOpen.value && !action.value) {
    void speedTestHome.start()
  }
}

function cancel() {
  if (!unitPickerOpen.value && !action.value) {
    speedTestHome.cancel()
  }
}

function setUnitPicker(open: boolean) {
  if (action.value) {
    return
  }
  unitPickerOpen.value = open
  syncTabBar(open)
}

function chooseUnit(next: SpeedUnit) {
  if (unitPickerOpen.value) {
    speedUnitPreference.setUnit(next)
    setUnitPicker(false)
  }
}

async function openTool(path: 'pages/network-info/index' | 'pages/history/index') {
  if (unitPickerOpen.value || action.value || navigating) {
    return
  }
  navigating = true
  try {
    await runOperation(() => openPage({ path }))
  }
  catch {
    wx.showToast({ title: '暂无法打开页面，请重试', icon: 'none' })
  }
  finally {
    navigating = false
  }
}
</script>

<template>
  <view class="ps-theme speed-home" :style="{ paddingBottom: `calc(var(--ps-tab-bar-height) + ${layout.bottomInset}px)` }">
    <view class="speed-home__main" :aria-hidden="unitPickerOpen || !!action">
      <AppHeader title="精准测速" :layout="layout">
        <template #subtitle>
          <text>快速了解当前网络表现</text>
        </template>
      </AppHeader>

      <scroll-view class="speed-home__scroll" :scroll-y="!unitPickerOpen && !action" enhanced :show-scrollbar="false" :bindscroll="scrollEvent">
        <view class="speed-home__content">
          <SpeedTestCard
            :state="homeState"
            :unit="unit"
            :connection-type="connectionType"
            :animate-start-ring="animateStartRing"
            :result-feedback="resultFeedback"
            :publication-note="publicationNote"
            :retry-publication="retryPublication"
            @retry-comparison="retryComparison"
            @open-public-preview="openPublicPreview"
            @start="start"
            @cancel="cancel"
            @retest="start"
            @open-unit-picker="setUnitPicker(true)"
          />

          <text v-if="comparisonEligibility === 'unavailable'" class="speed-home__comparison-note">
            本次成绩无法对比或公开，可重新测速。
          </text>
          <text v-else-if="comparisonEligibility === 'expired'" class="speed-home__comparison-note">
            本次成绩已过 7 天，可重新测速后对比。
          </text>
          <text
            v-else-if="resultFeedback?.comparison?.status === 'ready' || resultFeedback?.comparison?.status === 'insufficient'"
            class="speed-home__comparison-note"
          >
            百分比基于同节点、同口径的近 7 天用户分享成绩，仅供参考。
          </text>

          <view class="speed-home__network" :class="{ 'speed-home__network--result': hasResult }">
            <button
              class="speed-home__tool"
              :disabled="unitPickerOpen"
              :aria-label="`当前网络，${summary.connection}，查看详情`"
              hover-class="speed-home__tool--pressed"
              @tap="openTool('pages/network-info/index')"
            >
              <image class="speed-home__tool-icon" :src="networkIcon" mode="aspectFit" aria-hidden="true" />
              <template v-if="hasResult">
                <text class="speed-home__tool-text">当前网络</text>
                <text class="speed-home__result-connection">{{ summary.connection }}</text>
              </template>
              <view v-else class="speed-home__tool-text">
                <text class="speed-home__field-label">当前网络</text>
                <text class="speed-home__connection">{{ summary.connection }}</text>
              </view>
              <image class="speed-home__chevron" src="/assets/shell/chevron-down.png" mode="aspectFit" aria-hidden="true" />
            </button>
            <view v-if="!hasResult" class="speed-home__network-fields">
              <view class="speed-home__network-field">
                <text class="speed-home__field-label">信号强度</text>
                <text class="speed-home__field-value">{{ summary.signal }}</text>
              </view>
              <view class="speed-home__network-field">
                <text class="speed-home__field-label">公网出口 IP</text>
                <text class="speed-home__field-value">{{ summary.publicIp }}</text>
              </view>
              <view class="speed-home__network-divider" aria-hidden="true" />
            </view>
          </view>

          <button
            class="speed-home__tool speed-home__history"
            :class="{ 'speed-home__history--result': hasResult }"
            :disabled="unitPickerOpen"
            hover-class="speed-home__tool--pressed"
            @tap="openTool('pages/history/index')"
          >
            <image
              class="speed-home__tool-icon"
              src="/features/history/components/history-clock.png"
              mode="aspectFit"
              aria-hidden="true"
            />
            <text class="speed-home__tool-text">测速历史</text>
            <image class="speed-home__chevron" src="/assets/shell/chevron-down.png" mode="aspectFit" aria-hidden="true" />
          </button>

          <InlineAd
            v-if="adEnabled"
            page="speedTest"
            :ad-unit-ids="adUnitIds"
            :content-ready="speedStatus === 'idle' || speedStatus === 'succeeded'"
            :operation-active="operationActive || unitPickerOpen || !!action || !!prompt || busy"
            :speed-test-active="speedTestActive"
            :viewport="viewport"
            :layout-revision="layoutRevision"
            :scroll-selector="scrollSelector"
            @layoutchange="restoreScroll"
          />
        </view>
      </scroll-view>
    </view>

    <ActionOverlay
      :open="unitPickerOpen"
      kind="sheet"
      title="测速单位"
      :bottom-inset="layout.bottomInset"
      @close="setUnitPicker(false)"
    >
      <view class="speed-home__units" aria-role="radiogroup" aria-label="测速单位">
        <button
          v-for="option in units"
          :key="option"
          class="speed-home__unit-option"
          :class="{ 'speed-home__unit-option--selected': option === unit }"
          aria-role="radio"
          :aria-label="`${option}，${unitDescriptions[option]}`"
          :aria-checked="option === unit"
          @tap="chooseUnit(option)"
        >
          <view class="speed-home__unit-label" aria-hidden="true">
            <text>{{ option }}</text>
            <text v-if="option === unit" class="speed-home__unit-check">✓</text>
          </view>
          <text class="speed-home__unit-description">{{ unitDescriptions[option] }}</text>
        </button>
      </view>
      <text class="speed-home__unit-note">1 MB/s = 8 Mbps</text>
    </ActionOverlay>

    <HistoryPublicationSheet
      v-if="action"
      :action="action"
      :preview="publication?.preview ?? null"
      :withdrawal-time="result?.completedAt"
      :unit="unit"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :feedback="feedback || (action === 'publish' && publication?.eligibility === 'expired' ? '已到公开截止时间。' : '')"
      :can-publish="publication?.eligibility === 'ready'"
      :confirm-disabled="blocked"
      @close="closePublication"
      @confirm="confirmPublication"
    />
    <IdentityLogin :prompt="prompt" @login="confirmation.login()" @cancel="confirmation.cancelLogin()" />
  </view>
</template>

<style scoped>
.speed-home {
  box-sizing: border-box;
  height: 100vh;
}

.speed-home__main {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.speed-home__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.speed-home__content {
  --speed-home-summary-text-inset: 47px;

  padding: 10px var(--ps-page-gutter) 12px;
}

.speed-home__comparison-note {
  display: block;
  padding: 0 2px;
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.speed-home__network {
  margin-top: 12px;
  border-bottom: 1px solid var(--ps-color-line);
}

.speed-home__network--result {
  margin-top: 8px;
}

.speed-home__tool {
  box-sizing: border-box;
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  min-height: 52px;
  padding: 5px 16px;
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--ps-color-text);
  text-align: left;
  background: transparent;
  border-radius: 0;
}

.speed-home__tool::after,
.speed-home__unit-option::after {
  border: 0;
}

.speed-home__tool--pressed {
  background: var(--ps-color-accent-soft);
}

.speed-home__tool-icon {
  flex: none;
  width: 20px;
  height: 20px;
}

.speed-home__network:not(.speed-home__network--result) .speed-home__tool-icon {
  width: 30px;
  height: 18px;
}

.speed-home__network--result .speed-home__tool {
  min-height: 48px;
  padding-right: 15px;
  padding-left: 14px;
}

.speed-home__result-connection {
  max-width: 45%;
  font-size: 13px;
  font-weight: 400;
  color: var(--ps-color-muted);
  text-align: right;
  overflow-wrap: anywhere;
}

.speed-home__tool-text {
  flex: 1;
  min-width: 0;
}

.speed-home__network:not(.speed-home__network--result) .speed-home__tool-text {
  margin-left: calc(var(--speed-home-summary-text-inset) - 16px - 30px - 10px);
}

.speed-home__history:not(.speed-home__history--result) .speed-home__tool-text {
  margin-left: calc(var(--speed-home-summary-text-inset) - 16px - 20px - 10px);
}

.speed-home__chevron {
  flex: none;
  width: 16px;
  height: 16px;
  transform: rotate(-90deg);
}

.speed-home__field-label {
  display: block;
  font-size: 11px;
  font-weight: 400;
  line-height: 16px;
  color: var(--ps-color-muted);
}

.speed-home__connection {
  display: block;
  font-size: 18px;
  font-weight: 600;
  line-height: 23px;
}

.speed-home__network-fields {
  position: relative;
  display: flex;
  padding: 5px calc(var(--speed-home-summary-text-inset) - 14px - 11px) 6px;
  margin: 0 14px;
  border-top: 1px solid var(--ps-color-line);
}

.speed-home__network-field {
  flex: 1;
  min-width: 0;
  padding: 0 11px;
  text-align: left;
}

.speed-home__network-divider {
  position: absolute;
  top: 11px;
  left: 50%;
  width: 1px;
  height: 26px;
  background: var(--ps-color-line);
  transform: translateX(-50%);
}

.speed-home__field-value {
  display: block;
  margin-top: 1px;
  font-size: 16px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.speed-home__history {
  min-height: 60px;
  border-bottom: 1px solid var(--ps-color-line);
}

.speed-home__history--result {
  min-height: 48px;
  margin: 8px 0 12px;
  border-bottom: 0;
}

.speed-home__units {
  display: flex;
  flex-direction: column;
  gap: 11px;
  margin-top: 13px;
}

.speed-home__unit-option {
  box-sizing: border-box;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 48px;
  padding: 5px 14px;
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--ps-color-text);
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.speed-home__unit-option--selected {
  background: var(--ps-color-accent-soft);
}

.speed-home__unit-label {
  display: flex;
  flex: none;
  gap: 14px;
  align-items: center;
}

.speed-home__unit-check {
  color: var(--ps-color-accent);
}

.speed-home__unit-description,
.speed-home__unit-note {
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.speed-home__unit-description {
  min-width: 0;
  text-align: right;
  overflow-wrap: anywhere;
}

.speed-home__unit-note {
  display: block;
  margin: 24px 0 10px;
}
</style>
