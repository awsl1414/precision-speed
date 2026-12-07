<script setup lang="ts">
import type { LocalIpField } from '../../features/network-info'
import { computed, onHide, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { formatLocalIpField, formatNetworkSummary, formatPublicIpField, formatSignalFailureHint, initialNetworkDetails } from '../../features/network-info'
import { goBack, openSignalHelp } from '../../platform/wechat/navigation'
import { networkInformation } from '../../platform/wechat/network'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({
  navigationBarTitleText: '当前网络信息',
  disableScroll: true,
})

const addressLabels = { publicIp: '公网出口 IP', localIp: '局域网 IP' }
const details = ref(initialNetworkDetails)
const layout = ref(readWindowLayout())
const feedback = ref<{ text: string, warning: boolean }>()
const copying = ref(false)
let unsubscribe: (() => void) | undefined

const summary = computed(() => formatNetworkSummary(details.value.summary))
const addresses = computed(() => {
  const { localIp, publicIp } = details.value
  return [
    {
      key: 'publicIp',
      label: addressLabels.publicIp,
      text: formatPublicIpField(publicIp),
      canCopy: publicIp.status === 'available',
    },
    {
      key: 'localIp',
      label: addressLabels.localIp,
      text: formatLocalIpField(localIp),
      canCopy: localIp.status === 'available',
    },
  ]
})
const loading = computed(() => {
  const { localIp, summary: { connection, signal } } = details.value
  return [connection, signal, localIp].some(field => field.status === 'loading')
})
const showSignalHelp = computed(() => details.value.summary.signal.status === 'unavailable')
const signalHint = computed(() => formatSignalFailureHint(details.value.summary.signalReason))

/** 局域网地址读不到时的页面提示；能重试与不能重试分开说，避免用户反复刷新一个本就不会通过的接口。 */
function localIpNotice(field: LocalIpField): string | undefined {
  if (field.status === 'unsupported') {
    return '当前设备不支持读取局域网 IP。'
  }
  if (field.status === 'failed') {
    return '局域网 IP 读取失败，刷新后可重试。'
  }
  if (field.status === 'unavailable') {
    return '局域网 IP 暂不可用，刷新后可重试。'
  }
}

const notice = computed(() => {
  if (feedback.value) {
    return feedback.value
  }
  const { localIp, summary: { connection } } = details.value
  if (connection.status === 'available' && connection.value === 'offline') {
    return { text: '网络连接恢复后，可以刷新当前信息。', warning: false }
  }
  // 两个字段同时读不到时都要给结论：只留一条会让另一个字段没有下一步。
  // 真机上「信号强度：系统未提供」与「局域网 IP：读取失败」正是同时出现的组合。
  const messages = [
    localIpNotice(localIp),
    // 信号读不到时给可执行的下一步（去授权、开定位、开 Wi-Fi 或刷新重试），不再只给一句笼统说明。
    signalHint.value ?? (showSignalHelp.value ? '部分设备暂时无法读取实测信号强度。' : undefined),
  ].filter(message => message !== undefined)
  if (!messages.length) {
    return undefined
  }
  // 只有信号强度那条带可执行动作，因此它决定是否用警告样式。
  return { text: messages.join(' '), warning: signalHint.value !== undefined }
})

function stopUpdates() {
  unsubscribe?.()
  unsubscribe = undefined
  details.value = initialNetworkDetails
  feedback.value = undefined
}

onShow(() => {
  layout.value = readWindowLayout()
  stopUpdates()
  unsubscribe = networkInformation.subscribeDetails((snapshot) => {
    if (snapshot.revision !== details.value.revision || snapshot.publicIp.status !== details.value.publicIp.status) {
      feedback.value = undefined
    }
    details.value = snapshot
  })
})
onHide(stopUpdates)
onUnload(stopUpdates)
onResize(() => {
  layout.value = readWindowLayout()
})

function refresh() {
  networkInformation.refresh()
}

async function copyAddress(event: WechatMiniprogram.BaseEvent) {
  const field: unknown = event.currentTarget.dataset.field
  if ((field !== 'publicIp' && field !== 'localIp') || copying.value) {
    return
  }
  copying.value = true
  feedback.value = undefined
  const result = await networkInformation.copyAddress(field)
  copying.value = false
  const label = addressLabels[field]
  if (result === 'copied') {
    feedback.value = { text: `已复制${label}。`, warning: false }
  }
  else if (result === 'failed') {
    feedback.value = { text: `复制失败，请再次点击${label} 旁的「复制」。`, warning: true }
  }
}

async function back() {
  try {
    await goBack('speed')
  }
  catch {
    feedback.value = { text: '返回失败，请重试。', warning: true }
  }
}

async function viewSignalHelp() {
  try {
    await openSignalHelp()
  }
  catch {
    feedback.value = { text: '说明暂时无法打开，请重试。', warning: true }
  }
}
</script>

<template>
  <view class="ps-theme network-info" :style="{ paddingBottom: `${layout.bottomInset}px` }">
    <AppHeader title="当前网络信息" :layout="layout" show-back @back="back" />
    <scroll-view class="network-info__scroll" :scroll-y="true">
      <view class="network-info__content">
        <view class="network-info__row network-info__connection">
          <text class="network-info__label network-info__eyebrow">当前连接</text>
          <text class="network-info__value network-info__type">{{ summary.connection }}</text>
        </view>
        <view class="network-info__row network-info__signal">
          <text class="network-info__label">信号强度</text>
          <text class="network-info__value network-info__signal-value">{{ summary.signal }}</text>
        </view>
        <view v-for="address in addresses" :key="address.key" class="network-info__row network-info__address">
          <view class="network-info__address-text" :class="{ 'network-info__address-text--with-ip': address.canCopy }">
            <text class="network-info__address-label">{{ address.label }}</text>
            <text v-if="address.canCopy" class="network-info__ip">{{ address.text }}</text>
          </view>
          <button
            v-if="address.canCopy"
            class="network-info__button network-info__copy"
            hover-class="network-info__button--pressed"
            :aria-label="`复制${address.label}`"
            :data-field="address.key"
            :disabled="copying"
            @tap="copyAddress"
          >
            复制
          </button>
          <text
            v-else
            class="network-info__value network-info__address-status"
            :class="{ 'network-info__address-status--muted': address.key === 'localIp' || details.publicIp.status === 'offline' }"
          >
            {{ address.text }}
          </text>
        </view>
        <text class="network-info__ip-help">配置了 Hub 服务时，进入本页会自动获取本次连接的公网出口 IP，该服务因此会看到这个地址；返回的地址仅在本页显示，可手动复制。</text>
        <text v-if="details.publicIp.status === 'unavailable'" class="network-info__ip-failure" aria-live="polite">
          本次未取得公网出口 IP，可点「刷新」重试。
        </text>
        <button
          class="network-info__button network-info__refresh"
          hover-class="network-info__button--pressed"
          aria-label="刷新设备网络信息"
          @tap="refresh"
        >
          {{ loading ? '刷新中…' : '刷新' }}
        </button>
        <view v-if="notice" class="network-info__notice" :class="{ 'network-info__notice--warning': notice.warning }" aria-live="polite">
          {{ notice.text }}
        </view>
        <button
          v-if="showSignalHelp"
          class="network-info__button network-info__help"
          hover-class="network-info__button--pressed"
          @tap="viewSignalHelp"
        >
          <image class="network-info__help-icon" src="/features/network-info/book-open.png" mode="aspectFit" :aria-hidden="true" />
          <text>查看信号强度说明</text>
        </button>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.network-info {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
  color: var(--ps-color-text);
  background: var(--ps-color-canvas);
}

.network-info__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.network-info__content {
  padding: 24px var(--ps-page-gutter) 24px;
}

.network-info__row {
  box-sizing: border-box;
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 12px 14px;
  border-bottom: 1px solid var(--ps-color-line);
}

.network-info__value {
  display: block;
  flex: 1;
  min-width: 0;
  text-align: right;
  overflow-wrap: anywhere;
}

.network-info__connection {
  min-height: 81px;
  padding-top: 16px;
  padding-bottom: 16px;
}

/* 四行标签共用同一左边缘：行首不再放图标，标签列宽随内容自适应。 */
.network-info__label {
  flex: none;
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--ps-color-text);
}

.network-info__eyebrow {
  font-weight: 400;
  color: var(--ps-color-muted);
}

.network-info__type {
  font-size: 25px;
  font-weight: 700;
  line-height: 32px;
}

.network-info__signal {
  min-height: 49px;
}

.network-info__signal .network-info__label {
  font-size: 14px;
  line-height: 20px;
}

.network-info__signal-value {
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.network-info__address {
  gap: 10px;
  min-height: 78px;
}

.network-info__address-text {
  flex: none;
  font-size: 13px;
  line-height: 18px;
}

.network-info__address-text--with-ip {
  flex: 1;
  min-width: 0;
}

.network-info__address-label {
  display: block;
  font-weight: 500;
  color: var(--ps-color-text);
}

.network-info__ip {
  display: block;
  margin-top: 8px;
  line-height: 17px;
  color: var(--ps-color-text);
  overflow-wrap: anywhere;
}

.network-info__address-status {
  font-size: 13px;
  line-height: 17px;
}

.network-info__address-status--muted {
  color: var(--ps-color-muted);
}

.network-info__ip-help,
.network-info__ip-failure {
  display: block;
  margin: 12px 6px 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.network-info__ip-failure {
  margin-top: 24px;
  color: var(--ps-color-accent);
}

.network-info__button {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 8px 12px;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 21px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.network-info__button::after {
  border: 0;
}

.network-info__button--pressed {
  background: var(--ps-color-accent-soft);
}

.network-info__copy {
  flex: none;
  width: 55px;
  padding-right: 8px;
  padding-left: 8px;
}

.network-info__refresh {
  width: 100%;
  min-height: 47px;
  margin-top: 14px;
}

.network-info__ip-help + .network-info__refresh {
  margin-top: 28px;
}

.network-info__notice {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  min-height: 65px;
  padding: 8px 14px;
  margin-top: 14px;
  font-size: 13px;
  line-height: 21px;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
  background: var(--ps-color-accent-soft);
  border-radius: 10px;
}

.network-info__notice--warning {
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
}

.network-info__help-icon {
  flex: none;
  width: 20px;
  height: 20px;
}

.network-info__help {
  gap: 12px;
  justify-content: flex-start;
  width: 100%;
  min-height: 48px;
  margin-top: 12px;
  color: var(--ps-color-text);
  text-align: left;
}
</style>
