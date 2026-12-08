<script setup lang="ts">
import type { ReportingFailureKind } from '../../features/result-reporting/contracts.ts'
import type { SpeedUnit } from '../../features/speed-units'
import { computed, onHide, onResize, onShow, onUnload, ref, shallowRef } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { speedUnitPreference } from '../../features/history/speed-unit-preference'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { openPublicScoreEntry } from '../../features/identity/public-score-entry.ts'
import { identitySurface } from '../../features/identity/sources.ts'
import { publishScoreActions, useIdentityPrompt } from '../../features/identity/use-identity-prompt.ts'
import { formatNetworkSummary, initialNetworkDetails } from '../../features/network-info'
import SpeedTestCard from '../../features/speed-test/ui/SpeedTestCard.vue'
import { openPage, syncTabBar } from '../../platform/wechat/navigation'
import { networkInformation } from '../../platform/wechat/network'
import { speedTestHome } from '../../platform/wechat/speed-test-runtime'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '精准测速', disableScroll: true })

// 登录后仍无保存回执时的引导文案。放在这里是因为它是页面的话（结果区说明），不是身份动作描述。
// 有原因分类时按分类给出下一步：只留「没有保存回执」，用户不知道是没登录、凭证过期还是网络失败。
// 通用文案不能把用户指向「测速历史」：走到这里的轮次从未保存过，历史里没有可公开的对象。
// 真正能解决问题的动作是重新测速，让新一轮带上当时的登录状态。
const PUBLIC_SCORE_NEEDS_SAVE = '这轮成绩没有远端保存回执，所以无法公开。在登录状态下重新测速一次，本轮成绩就会保存并可公开。读取仍在本机测速历史里。'
const REPORTING_FAILURE_NOTES: Record<ReportingFailureKind, string> = {
  'no-community': '这轮成绩没有保存到远端：当前版本没有开启远端成绩保存。读数仍在本机测速历史里。',
  'unavailable': '这轮成绩没有保存到远端：远端成绩保存暂时不可用。稍后可以到「测速历史」重试。',
  'signed-out': '这轮成绩没有保存到远端：测速时没有登录。登录后重新测速一次就会自动保存。',
  'credential-expired': '这轮成绩没有保存到远端：测速时的登录状态已过期。重新登录后再测速一次即可保存。',
  'scope-mismatch': '这轮成绩没有保存到远端：测速过程中切换了账号，这一轮不能归给当前账号。切回原账号重新测速一次即可。',
  'guest-credential': '这轮成绩没有保存到远端：游客凭证没能签发，这一轮没有上报。这是服务端问题，稍后重试即可；读数仍在本机测速历史里。',
  'network': '这轮成绩没有保存到远端：上传时请求失败。网络恢复后可以到「测速历史」重试。',
  'uuid-unavailable': '这轮成绩没有保存到远端：本机没能生成本轮的上报标识，因此没有发出保存请求。重新测速一次即可。',
  'out-of-window': '这轮成绩没有保存到远端：已经超出提交窗口，本次不再上报。重新测速一次即可保存最新读数。',
  'not-registered': '这轮成绩没有保存到远端：本轮读数没有通过本端登记（口径未核准或超出部署上限）。重新测速一次即可。',
  'session-renewed': '这轮成绩没有保存到远端：测速期间的登录状态变了（登录、重新登录或退出），这一轮没有按新身份保存。下次请先登录再测速，这样成绩才会保存。',
}

const units: readonly SpeedUnit[] = ['Mbps', 'MB/s']
const unitDescriptions: Record<SpeedUnit, string> = { 'Mbps': '兆比特每秒', 'MB/s': '兆字节每秒' }
const layout = ref(readWindowLayout())
const home = shallowRef(speedTestHome.getSnapshot())
const pageVisible = ref(false)
const network = shallowRef(initialNetworkDetails.summary)
const unit = ref(speedUnitPreference.getUnit())
const unitPickerOpen = ref(false)
// 结果区的「公开成绩」登录入口：复用社区那份身份面，不另建登录流程。
const { prompt: loginPrompt, login: confirmLogin, cancelLogin, dispose: disposeLoginPrompt } = useIdentityPrompt(identitySurface, publishScoreActions)
// 没有保存回执时点击的结果说明：入口常驻后必须告诉用户差什么，而不是只剩一个按不动的按钮。
const publicScoreNote = ref('')
const displayedHome = computed(() => home.value.display ?? home.value)
const homeState = computed(() => displayedHome.value.state)
// 结果区反馈只来自本轮真实事实：本机是否留存。没有排行对比或公开结果时卡片不显示对应状态。
const resultFeedback = computed(() => home.value.resultFeedback)
const waitingForCandidates = computed(() => home.value.state.status === 'running' && home.value.state.waitingForCandidates === true)
const startDisabled = computed(() => unitPickerOpen.value || home.value.state.status === 'running')
const animateStartRing = computed(() => pageVisible.value && !unitPickerOpen.value && home.value.state.status === 'idle')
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
// 远端未开启成绩保存时 Hub 不保存本轮；只对当前这轮显示状态，不把本机成功当成远端已保存。
const reportingDisabled = computed(() => homeState.value.status === 'succeeded' && home.value.reporting === 'disabled')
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
} = useInlineAdPlacement('speedTest', '.speed-home__scroll', () => [speedStatus.value, summary.value])

function disconnectPage() {
  pageVisible.value = false
  stopUpdates?.()
  stopUpdates = undefined
  unitPickerOpen.value = false
}

onShow(() => {
  disconnectPage()
  layout.value = readWindowLayout()
  syncTabBar()
  // 回到页面时不沿用上一次的说明：它描述的是一轮已经过去的点击。
  publicScoreNote.value = ''
  home.value = speedTestHome.getSnapshot()
  unit.value = speedUnitPreference.getUnit()
  const stopHome = speedTestHome.subscribe(snapshot => home.value = snapshot)
  const stopNetwork = networkInformation.subscribeSummary(snapshot => network.value = snapshot)
  const stopUnit = speedUnitPreference.subscribe(() => unit.value = speedUnitPreference.getUnit())
  stopUpdates = () => {
    stopHome()
    stopNetwork()
    stopUnit()
  }
  speedTestHome.onPageShow()
  pageVisible.value = true
})
onHide(disconnectPage)
onUnload(() => {
  disconnectPage()
  disposeLoginPrompt()
  speedTestHome.onPageUnload()
})
onResize(() => layout.value = readWindowLayout())

function start() {
  if (pageVisible.value && !unitPickerOpen.value) {
    publicScoreNote.value = ''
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

async function openTool(path: 'pages/network-info/index' | 'history/pages/index') {
  if (unitPickerOpen.value || navigating) {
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

// 公开预览的目标是 Hub 私存成绩，只能用记录上保存回执里的 `resultId`，不能用本机轮次键。
// 入口在成功态常驻，因此未登录点击先走登录：用户不知道这项能力需要账号，藏入口只会让功能消失；
// 登录后仍无回执时给出“先保存”的说明（`publicScoreNote`），不拿本机轮次键凑预览目标。
async function openPublicPreview(resultId?: string) {
  if (unitPickerOpen.value || navigating) {
    return
  }
  navigating = true
  try {
    const entry = await openPublicScoreEntry(identitySurface, resultId)
    if (entry.status === 'failed') {
      wx.showToast({ title: entry.message, icon: 'none' })
      return
    }
    // 取消与占用都停在原地：结果区保持原状，本轮读数不丢。
    if (entry.status === 'cancelled' || entry.status === 'busy') {
      return
    }
    if (entry.status === 'needs-save') {
      // 有原因分类时给出具体下一步；没有分类（未接入上报）时保留原来的通用说明。
      const failure = resultFeedback.value?.reportingFailure
      publicScoreNote.value = failure ? REPORTING_FAILURE_NOTES[failure] : PUBLIC_SCORE_NEEDS_SAVE
      return
    }
    publicScoreNote.value = ''
    await runOperation(() => openPage({ path: 'history/pages/detail', query: { resultId: entry.resultId } }))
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

      <scroll-view class="speed-home__scroll" :scroll-y="!unitPickerOpen" enhanced :show-scrollbar="false" :bindscroll="scrollEvent">
        <view class="speed-home__content">
          <SpeedTestCard
            :state="homeState"
            :unit="unit"
            :connection-type="connectionType"
            :animate-start-ring="animateStartRing"
            :waiting-for-candidates="waitingForCandidates"
            :start-disabled="startDisabled"
            :result-feedback="resultFeedback"
            @start="start()"
            @cancel="cancel"
            @retest="start()"
            @open-unit-picker="setUnitPicker(true)"
            @open-public-preview="openPublicPreview"
          />

          <view v-if="homeState.status === 'succeeded' && homeState.localHistory?.kind === 'not-retained'" aria-role="status">
            <text>本次成绩未保留在本机测速历史中。</text>
          </view>

          <view v-if="reportingDisabled" class="speed-home__reporting" aria-role="status">
            <text>本轮成绩未保存到远端：远端当前未开启成绩保存，本次读数只保留在本机历史。</text>
          </view>

          <!-- 登录后仍无保存回执时的引导：说明差什么和去哪里公开，不放任按钮空点。 -->
          <view v-if="publicScoreNote" class="speed-home__public-note" aria-role="status">
            <text>{{ publicScoreNote }}</text>
          </view>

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
            <!-- 局域网地址长度不定（IPv6 明显长于公网 IPv4），不并入上面两列：独占一行才能完整显示。 -->
            <view v-if="!hasResult" class="speed-home__network-address">
              <text class="speed-home__field-label">局域网 IP</text>
              <text class="speed-home__field-value">{{ summary.localIp }}</text>
            </view>
          </view>

          <button
            class="speed-home__tool speed-home__history"
            :class="{ 'speed-home__history--result': hasResult }"
            :disabled="unitPickerOpen"
            hover-class="speed-home__tool--pressed"
            @tap="openTool('history/pages/index')"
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
            :operation-active="operationActive || unitPickerOpen"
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

    <IdentityLogin :prompt="loginPrompt" @login="confirmLogin" @cancel="cancelLogin" />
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

.speed-home__reporting {
  display: block;
  padding: 8px 2px 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.speed-home__public-note {
  display: block;
  padding: 8px 2px 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-warning);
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
  padding: 5px calc(var(--speed-home-summary-text-inset) - 14px - 11px) 4px;
  margin: 0 14px;
  border-top: 1px solid var(--ps-color-line);
}

/* 与上面两列的标签对齐：行内左缩进等于列内缩进加字段内边距。 */
.speed-home__network-address {
  padding: 0 calc(var(--speed-home-summary-text-inset) - 14px) 8px;
  margin: 0 14px;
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
