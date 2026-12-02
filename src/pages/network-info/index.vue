<script setup lang="ts">
import { computed, onHide, onResize, onShow, onUnload, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import { formatNetworkField, formatNetworkSummary, initialNetworkDetails } from '../../features/network-info'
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
const connectionIcon = computed(() => {
  const { connection } = details.value.summary
  return connection.status === 'available'
    && connection.value !== 'wifi' && connection.value !== 'unknown' && connection.value !== 'offline'
    ? '/features/network-info/signal-high.png'
    : '/features/network-info/wifi.png'
})
const publicIpLabels = {
  disabled: '暂不可用',
  checking: '检查连接中…',
  ready: '待查询',
  offline: '离线时无法查询',
  paused: '测速中暂停',
  loading: '查询中…',
  unavailable: '暂不可用',
}
const addresses = computed(() => {
  const { localIp, publicIp } = details.value
  return [
    {
      key: 'publicIp',
      label: addressLabels.publicIp,
      text: publicIp.status === 'available' ? publicIp.value : publicIpLabels[publicIp.status],
      canCopy: publicIp.status === 'available',
    },
    {
      key: 'localIp',
      label: addressLabels.localIp,
      text: formatNetworkField(localIp),
      canCopy: localIp.status === 'available',
    },
  ]
})
const publicIpAction = computed(() => {
  switch (details.value.publicIp.status) {
    case 'disabled': return { label: '查询公网出口 IP', disabled: true }
    case 'checking': return { label: '检查连接中…', disabled: true }
    case 'offline': return { label: '联网后可查询', disabled: true }
    case 'loading': return { label: '查询中…', disabled: true }
    case 'paused': return { label: '测速结束后可查询', disabled: true }
    case 'ready': return { label: '查询公网出口 IP', disabled: false }
    case 'unavailable': return { label: '重试公网出口查询', disabled: false }
    case 'available': return { label: '重新查询公网出口 IP', disabled: false }
  }
})
const loading = computed(() => {
  const { localIp, summary: { connection, signal } } = details.value
  return [connection, signal, localIp].some(field => field.status === 'loading')
})
const showSignalHelp = computed(() => details.value.summary.signal.status === 'unavailable')
const notice = computed(() => {
  if (feedback.value) {
    return feedback.value
  }
  const { localIp, summary: { connection } } = details.value
  if (connection.status === 'available' && connection.value === 'offline') {
    return { text: '网络连接恢复后，可以刷新当前信息。', warning: false }
  }
  if (localIp.status === 'unavailable') {
    return { text: '局域网 IP 暂不可用，刷新后可重试。', warning: false }
  }
  return showSignalHelp.value ? { text: '部分设备暂时无法读取实测信号强度。', warning: false } : undefined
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

function refreshPublicIp() {
  void networkInformation.refreshPublicIp()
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
          <view class="network-info__row-heading network-info__connection-heading">
            <image class="network-info__connection-icon" :src="connectionIcon" mode="aspectFit" :aria-hidden="true" />
            <text class="network-info__eyebrow">当前连接</text>
          </view>
          <text class="network-info__value network-info__type">{{ summary.connection }}</text>
        </view>
        <view class="network-info__row network-info__signal">
          <view class="network-info__row-heading">
            <image class="network-info__icon" src="/features/network-info/signal-high.png" mode="aspectFit" :aria-hidden="true" />
            <text class="network-info__label">信号强度</text>
          </view>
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
        <text class="network-info__ip-help">点按查询后，Precision Speed 的 Hub 服务将看到本次连接的公网出口 IP。返回的公网出口 IP 仅在本页显示，可手动复制。</text>
        <text v-if="details.publicIp.status === 'unavailable'" class="network-info__ip-failure" aria-live="polite">
          本次未取得公网出口 IP，请稍后重试。
        </text>
        <button
          class="network-info__button network-info__query"
          hover-class="network-info__button--pressed"
          :disabled="publicIpAction.disabled"
          @tap="refreshPublicIp"
        >
          {{ publicIpAction.label }}
        </button>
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
          <image class="network-info__icon" src="/features/network-info/book-open.png" mode="aspectFit" :aria-hidden="true" />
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

.network-info__row-heading {
  display: flex;
  flex: none;
  gap: 12px;
  align-items: center;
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

.network-info__connection-heading {
  gap: 6px;
}

.network-info__connection-icon {
  flex: none;
  width: 26px;
  height: 26px;
}

.network-info__eyebrow {
  font-size: 13px;
  line-height: 18px;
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

.network-info__icon {
  flex: none;
  width: 20px;
  height: 20px;
}

.network-info__label {
  font-size: 14px;
  font-weight: 600;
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
  font-weight: 600;
}

.network-info__ip {
  display: block;
  margin-top: 8px;
  line-height: 17px;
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

.network-info__query,
.network-info__refresh {
  width: 100%;
}

.network-info__query {
  margin-top: 28px;
  font-size: 13px;
}

.network-info__ip-failure + .network-info__query {
  margin-top: 12px;
}

.network-info__query[disabled] {
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  opacity: 0.55;
}

.network-info__refresh {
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
