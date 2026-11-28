<script setup lang="ts">
import type { SpeedUnit } from '../../features/speed-units'
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import { speedUnitPreference } from '../../features/history/runtime'
import { formatNetworkSummary, initialNetworkDetails } from '../../features/network-info'
import { toResultComparison } from '../../features/ranking/presentation.ts'
import { rankingRuntime } from '../../features/ranking/ranking-runtime.ts'
import SpeedTestCard from '../../features/speed-test/ui/SpeedTestCard.vue'
import { openPage, syncTabBar } from '../../platform/wechat/navigation'
import { networkInformation } from '../../platform/wechat/network'
import { speedTestHome } from '../../platform/wechat/speed-test-runtime'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '精准测速', disableScroll: true })

const units: readonly SpeedUnit[] = ['Mbps', 'MB/s']
const layout = ref(readWindowLayout())
const home = shallowRef(speedTestHome.getSnapshot())
const network = shallowRef(initialNetworkDetails.summary)
const unit = ref(speedUnitPreference.getUnit())
const unitPickerOpen = ref(false)
const result = computed(() => home.value.state.status === 'succeeded' ? home.value.state.result : undefined)
const resultRanking = rankingRuntime.createResultState(() => result.value)
const resultComparison = shallowRef(resultRanking.getSnapshot().comparison)
const rankingOwnership = shallowRef(rankingRuntime.getOwnershipActions())
let comparedRound: string | undefined
let openingPreview = false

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
    ...home.value.resultFeedback,
    roundId: record.id,
    comparison: toResultComparison(resultComparison.value, record.id),
    canOpenPublicPreview: comparisonEligibility.value === 'eligible' && rankingOwnership.value?.canOpenResultPreview(record) === true,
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

function disconnectPage() {
  stopUpdates?.()
  stopUpdates = undefined
  unitPickerOpen.value = false
}

function compareNewResult() {
  const round = result.value?.id
  if (round !== comparedRound) {
    comparedRound = round
    void resultRanking.refreshComparison()
  }
}

onShow(() => {
  disconnectPage()
  layout.value = readWindowLayout()
  syncTabBar()
  home.value = speedTestHome.getSnapshot()
  unit.value = speedUnitPreference.getUnit()
  const stopRanking = resultRanking.subscribe(snapshot => resultComparison.value = snapshot.comparison)
  const stopOwnership = rankingRuntime.subscribeOwnership(actions => rankingOwnership.value = actions)
  rankingOwnership.value = rankingRuntime.getOwnershipActions()
  const stopHome = speedTestHome.subscribe((snapshot) => {
    home.value = snapshot
    compareNewResult()
  })
  compareNewResult()
  const stopNetwork = networkInformation.subscribeSummary(snapshot => network.value = snapshot)
  const stopUnit = speedUnitPreference.subscribe(() => unit.value = speedUnitPreference.getUnit())
  stopUpdates = () => {
    stopHome()
    stopNetwork()
    stopUnit()
    stopRanking()
    stopOwnership()
  }
})
onHide(disconnectPage)
onUnload(disconnectPage)
onResize(() => layout.value = readWindowLayout())

function retryComparison(roundId: string) {
  if (result.value?.id === roundId && !unitPickerOpen.value) {
    void resultRanking.refreshComparison()
  }
}

async function openPublicPreview(roundId: string) {
  const record = result.value
  const ownership = rankingOwnership.value
  if (!ownership || record?.id !== roundId || unitPickerOpen.value || openingPreview
    || rankingRuntime.resultEligibility(record) !== 'eligible' || !ownership.canOpenResultPreview(record)) {
    return
  }
  openingPreview = true
  try {
    await ownership.openResultPreview(record)
  }
  catch {
    wx.showToast({ title: '暂无法打开公开预览，请重试', icon: 'none' })
  }
  finally {
    openingPreview = false
  }
}

function start() {
  if (!unitPickerOpen.value) {
    void speedTestHome.start()
  }
}

function cancel() {
  if (!unitPickerOpen.value) {
    speedTestHome.cancel()
  }
}

function setUnitPicker(open: boolean) {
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
  if (unitPickerOpen.value || navigating) {
    return
  }
  navigating = true
  try {
    await openPage({ path })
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
    <view class="speed-home__main" :aria-hidden="unitPickerOpen">
      <AppHeader title="精准测速" :layout="layout">
        <template #subtitle>
          <text>快速了解当前网络表现</text>
        </template>
      </AppHeader>

      <scroll-view class="speed-home__scroll" :scroll-y="!unitPickerOpen" enhanced :show-scrollbar="false">
        <view class="speed-home__content">
          <SpeedTestCard
            :state="home.state"
            :unit="unit"
            :connection-type="connectionType"
            :result-feedback="resultFeedback"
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

          <view class="speed-home__network">
            <button
              class="speed-home__tool"
              :disabled="unitPickerOpen"
              :aria-label="`当前网络，${summary.connection}，查看详情`"
              hover-class="speed-home__tool--pressed"
              @tap="openTool('pages/network-info/index')"
            >
              <image class="speed-home__tool-icon" :src="networkIcon" mode="aspectFit" aria-hidden="true" />
              <view class="speed-home__tool-text">
                <text class="speed-home__field-label">当前网络</text>
                <text class="speed-home__connection">{{ summary.connection }}</text>
              </view>
              <image class="speed-home__chevron" src="/assets/shell/chevron-down.png" mode="aspectFit" aria-hidden="true" />
            </button>
            <view v-if="home.state.status !== 'succeeded'" class="speed-home__network-fields">
              <view class="speed-home__network-field">
                <text class="speed-home__field-label">信号强度</text>
                <text class="speed-home__field-value">{{ summary.signal }}</text>
              </view>
              <view class="speed-home__network-field">
                <text class="speed-home__field-label">公网出口 IP</text>
                <text class="speed-home__field-value">{{ summary.publicIp }}</text>
              </view>
            </view>
          </view>

          <button
            class="speed-home__tool speed-home__history"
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
        </view>
      </scroll-view>
    </view>

    <ActionOverlay
      :open="unitPickerOpen"
      kind="sheet"
      title="速率单位"
      description="8 Mbps = 1 MB/s"
      :bottom-inset="layout.bottomInset"
      @close="setUnitPicker(false)"
    >
      <view class="speed-home__units" aria-role="radiogroup" aria-label="速率单位">
        <button
          v-for="option in units"
          :key="option"
          class="speed-home__unit-option"
          :class="{ 'speed-home__unit-option--selected': option === unit }"
          aria-role="radio"
          :aria-checked="option === unit"
          @tap="chooseUnit(option)"
        >
          <text>{{ option }}</text>
          <text v-if="option === unit" aria-hidden="true">✓</text>
        </button>
      </view>
    </ActionOverlay>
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

.speed-home__network .speed-home__tool-icon {
  width: 30px;
  height: 18px;
}

.speed-home__tool-text {
  flex: 1;
  min-width: 0;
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
  display: flex;
  align-items: stretch;
  padding: 5px 0 7px;
  margin: 0 14px;
  border-top: 1px solid var(--ps-color-line);
}

.speed-home__network-field {
  flex: 1;
  min-width: 0;
  padding: 0 2px;
}

.speed-home__network-field + .speed-home__network-field {
  padding-left: 14px;
  border-left: 1px solid var(--ps-color-line);
}

.speed-home__field-value {
  display: block;
  font-size: 16px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.speed-home__history {
  min-height: 60px;
  border-bottom: 1px solid var(--ps-color-line);
}

.speed-home__units {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}

.speed-home__unit-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 48px;
  padding: 0 14px;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ps-color-text);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.speed-home__unit-option--selected {
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-color: var(--ps-color-accent);
}
</style>
