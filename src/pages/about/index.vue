<script setup lang="ts">
import { onHide, onResize, onShow, ref } from 'wevu'
import AppHeader from '../../components/AppHeader.vue'
import InlineAd from '../../features/advertising/ui/InlineAd.vue'
import { useInlineAdPlacement } from '../../features/advertising/ui/use-inline-ad-placement'
import { hubReportingPreference } from '../../platform/wechat/hub-runtime'
import { openPage, syncTabBar, takeAboutTarget } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

const questions = [
  {
    id: 'metrics',
    question: '怎么看下载、上传和延迟？',
    answer: '下载对应设备接收数据，上传对应设备发送数据。延迟是一次请求往返的时间。测速结果反映当前设备到测速服务的连接。',
  },
  {
    id: 'units',
    question: 'Mbps 和 MB/s 有什么区别？',
    answer: '两种单位衡量相同的速率。8 Mbps 等于 1 MB/s，可以在测速首页切换。',
  },
  {
    id: 'comparison',
    question: '「超过 X%」是什么意思？',
    answer: '下载和上传分别与近 7 天内的有效可比公开成绩比较。可比成绩少于 20 条时暂不显示百分比。',
  },
  {
    id: 'signal-strength',
    question: '为什么读不到信号强度？',
    answer: '设备和微信提供的网络信息可能不同。网络类型描述连接方式，信号强度仅在取得实测值时显示。',
  },
  {
    id: 'data-usage',
    question: '测速为什么消耗流量？',
    answer: '测速需要传输数据，传输量随测量变化。使用蜂窝网络时请留意流量套餐。',
  },
  {
    id: 'history',
    question: '怎样回看、公开或撤回成绩？',
    answer: '成功成绩会自动保存到本机历史，并按服务条款默认保存到远端账号。你可以自行公开一条成绩，也可在已公开的记录上选择撤回。',
  },
  {
    id: 'reporting',
    question: '可以关闭成绩上报吗？',
    answer: '可以。关闭后新的测速成绩只保留在本机，不再保存到远端；已保存的成绩仍可查看和删除。可在本页「成绩上报」开关中随时重新开启。',
  },
] as const

type QuestionId = typeof questions[number]['id']

const layout = ref(readWindowLayout())
const expanded = ref<QuestionId>()
const scrollTarget = ref('')
const openingModeration = ref(false)

// 上报开关：仅在成绩出口已装配时出现；默认开启，关闭后新成绩只留在本机。
const reportingAvailable = hubReportingPreference?.available === true
const reportingEnabled = ref(true)
const reportingStatus = ref<'idle' | 'loading' | 'saving' | 'failed'>('idle')
const reportingNote = ref('')
// 写入结果未知时保留原动作键，供用户主动核对；核对前不自动重发或重开。
const reportingPending = ref(false)

async function loadReportingPreference() {
  if (!hubReportingPreference?.available) {
    return
  }
  reportingStatus.value = 'loading'
  const result = await hubReportingPreference.read()
  if (result.kind === 'ready') {
    reportingEnabled.value = result.enabled
    reportingStatus.value = 'idle'
    reportingNote.value = ''
    return
  }
  reportingStatus.value = 'failed'
  reportingNote.value = result.reason === 'signed-out'
    ? '登录后可查看和修改成绩上报开关。'
    : '暂时未能读取上报开关，稍后可重试。'
}

function syncPending() {
  reportingPending.value = hubReportingPreference?.pending() !== undefined
}

async function toggleReporting() {
  if (!hubReportingPreference?.available || reportingStatus.value === 'saving') {
    return
  }
  const previous = reportingEnabled.value
  const next = !previous
  // 微信开关在点按时已自行翻转；先按目标值更新，失败再回退，避免界面与远端状态不一致。
  reportingEnabled.value = next
  reportingStatus.value = 'saving'
  reportingNote.value = ''
  const result = await hubReportingPreference.set(next)
  reportingStatus.value = 'idle'
  syncPending()
  if (result.kind === 'applied') {
    reportingEnabled.value = result.enabled
    reportingNote.value = result.enabled ? '已开启成绩上报。' : '已关闭成绩上报，新成绩只保留在本机。'
    return
  }
  reportingEnabled.value = previous
  if (result.kind === 'unresolved') {
    reportingNote.value = '开关状态待核对，可按原动作查询回执。'
    return
  }
  reportingNote.value = result.reason === 'signed-out'
    ? '登录后才能修改成绩上报开关。'
    : '暂时未能修改上报开关，请稍后重试。'
}

async function checkReporting() {
  if (!hubReportingPreference?.available || reportingStatus.value === 'saving') {
    return
  }
  reportingStatus.value = 'saving'
  const result = await hubReportingPreference.check()
  reportingStatus.value = 'idle'
  syncPending()
  if (result.kind === 'applied') {
    reportingEnabled.value = result.enabled
    reportingNote.value = result.enabled ? '已确认：成绩上报已开启。' : '已确认：成绩上报已关闭。'
    return
  }
  if (result.kind === 'unresolved') {
    reportingNote.value = '仍未查到原动作回执，可稍后再核对。'
    return
  }
  reportingNote.value = '暂时无法核对开关状态，请稍后重试。'
}
const {
  enabled: adEnabled,
  adUnitIds,
  scrollEvent,
  scrollSelector,
  viewport,
  layoutRevision,
  speedTestActive,
  operationActive,
  restoreScroll,
} = useInlineAdPlacement('about', '.about__scroll', () => expanded.value)

onShow(() => {
  syncTabBar()
  layout.value = readWindowLayout()
  const target = takeAboutTarget()
  if (target || !adEnabled) {
    expanded.value = target
    scrollTarget.value = target ? `faq-${target}` : 'faq-start'
  }
  syncPending()
  void loadReportingPreference()
})

onHide(() => {
  scrollTarget.value = ''
})

onResize(() => {
  layout.value = readWindowLayout()
})

function toggleQuestion(id: QuestionId) {
  expanded.value = expanded.value === id ? undefined : id
}

async function openModeration() {
  if (openingModeration.value) {
    return
  }
  openingModeration.value = true
  try {
    await openPage({ path: 'pages/moderation/index' })
  }
  catch {
    wx.showToast({ title: '暂时无法打开举报处理', icon: 'none' })
  }
  finally {
    openingModeration.value = false
  }
}
</script>

<template>
  <view class="ps-theme about" :style="{ paddingBottom: `calc(var(--ps-tab-bar-height) + ${layout.bottomInset}px)` }">
    <AppHeader title="说明" :layout="layout">
      <template #subtitle>
        <text class="about__subtitle">测速指标、网络常识和使用说明</text>
      </template>
    </AppHeader>
    <scroll-view class="about__scroll" scroll-y :enhanced="adEnabled" :scroll-into-view="scrollTarget" :bindscroll="scrollEvent">
      <view id="faq-start" class="faq">
        <view v-for="item in questions" :id="`faq-${item.id}`" :key="item.id" class="faq__item">
          <button
            class="faq__question"
            :class="{ 'faq__question--expanded': expanded === item.id }"
            :aria-expanded="expanded === item.id"
            hover-class="faq__question--pressed"
            @tap="toggleQuestion(item.id)"
          >
            <text class="faq__label">{{ item.question }}</text>
            <image
              class="faq__chevron"
              :class="{ 'faq__chevron--expanded': expanded === item.id }"
              src="/assets/shell/chevron-down.png"
              mode="aspectFit"
              :aria-hidden="true"
            />
          </button>
          <template v-if="expanded === item.id">
            <view class="faq__answer-rule" />
            <view class="faq__answer">{{ item.answer }}</view>
          </template>
        </view>
        <InlineAd
          v-if="adEnabled"
          page="about"
          :ad-unit-ids="adUnitIds"
          :content-ready="true"
          :operation-active="operationActive"
          :speed-test-active="speedTestActive"
          :viewport="viewport"
          :layout-revision="layoutRevision"
          :scroll-selector="scrollSelector"
          @layoutchange="restoreScroll"
        />
        <view v-if="reportingAvailable" class="settings">
          <text class="settings__title">设置</text>
          <view class="settings__row">
            <view class="settings__labels">
              <text class="settings__label">成绩上报</text>
              <text class="settings__description">
                默认开启。关闭后新的测速成绩只保留在本机，不再保存到远端；已保存的成绩仍可查看和删除。
              </text>
            </view>
            <switch
              class="settings__switch"
              :checked="reportingEnabled"
              :disabled="reportingStatus === 'saving' || reportingStatus === 'loading'"
              color="#00687D"
              aria-label="成绩上报"
              @change="toggleReporting"
            />
          </view>
          <text v-if="reportingNote" class="settings__note" aria-live="polite">{{ reportingNote }}</text>
          <button v-if="reportingPending" class="settings__action" :disabled="reportingStatus === 'saving'" @tap="checkReporting">
            核对上次操作
          </button>
        </view>
        <view class="faq__item">
          <button class="faq__question" :disabled="openingModeration" hover-class="faq__question--pressed" @tap="openModeration">
            <text class="faq__label">举报处理</text>
            <image class="faq__chevron faq__chevron--link" src="/assets/shell/chevron-down.png" mode="aspectFit" :aria-hidden="true" />
          </button>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<json>
{
  "navigationBarTitleText": "说明",
  "disableScroll": true
}
</json>

<style scoped>
.about {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.about__subtitle {
  display: block;
  padding: 14px 0;
}

.about__scroll {
  flex: 1;
  height: 0;
  min-height: 0;
}

.faq {
  padding: 4px var(--ps-page-gutter) 20px;
}

.faq__item {
  border-bottom: 1px solid var(--ps-color-line);
}

.faq__item + .faq__item {
  margin-top: 10px;
}

.faq__question {
  box-sizing: border-box;
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 58px;
  padding: 16px 2px 16px 0;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 22px;
  color: var(--ps-color-text);
  text-align: left;
  white-space: normal;
  background: transparent;
  border-radius: 0;
}

.faq__question::after {
  border: 0;
}

.faq__question--pressed {
  background: var(--ps-color-accent-soft);
}

.faq__question--expanded {
  min-height: 54px;
  padding-top: 14px;
  padding-bottom: 14px;
}

.faq__label {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.faq__chevron {
  flex: none;
  width: 16px;
  height: 16px;
}

.faq__chevron--expanded {
  transform: rotate(180deg);
}

.faq__chevron--link {
  transform: rotate(-90deg);
}

.faq__answer-rule {
  margin: 0 14px;
  border-top: 1px solid var(--ps-color-line);
}

.faq__answer {
  box-sizing: border-box;
  min-height: 86px;
  padding: 11px 26px 10px 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.settings {
  padding: 18px 2px 4px;
  border-bottom: 1px solid var(--ps-color-line);
}

.settings__title {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--ps-color-muted);
}

.settings__row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
  padding-top: 10px;
}

.settings__labels {
  flex: 1;
  min-width: 0;
}

.settings__label {
  display: block;
  font-size: 14px;
  font-weight: 600;
  line-height: 22px;
  color: var(--ps-color-text);
}

.settings__description {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.settings__switch {
  flex: none;
  margin-top: 2px;
}

.settings__note {
  display: block;
  padding-top: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.settings__action {
  display: inline-block;
  padding: 5px 0;
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-accent);
  text-align: left;
  background: transparent;
  border-radius: 0;
}

.settings__action::after {
  border: 0;
}
</style>
