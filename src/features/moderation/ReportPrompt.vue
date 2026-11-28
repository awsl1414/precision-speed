<script setup lang="ts">
import type { ReportTarget } from '../../../shared/cloud/moderation.ts'
import type { IdentityPrompt } from '../identity/contracts.ts'
import type { ReportPromptState } from './report-prompt.ts'
import { computed, onUnmounted, ref, watch } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { openPage } from '../../platform/wechat/navigation.ts'
import IdentityLogin from '../identity/IdentityLogin.vue'
import { createModerationMutation } from './mutation.ts'
import { reportReasons } from './presentation.ts'
import { createReportPrompt } from './report-prompt.ts'
import { moderation } from './runtime.ts'

const props = withDefaults(defineProps<{
  target: ReportTarget | null
  bottomInset?: number
  topInset?: number
}>(), {
  bottomInset: 0,
  topInset: 0,
})
const emit = defineEmits<{ close: [] }>()
const { identity } = cloudRuntime
const state = ref<ReportPromptState>({ phase: 'editing', reasonLocked: false })
const login = ref<IdentityPrompt | null>(null)
const navigating = ref(false)
const prompt = createReportPrompt({
  identity,
  submit: moderation.submit,
  newMutation: createModerationMutation,
  publish: value => state.value = value,
})

const unsubscribe = identity.subscribe((snapshot) => {
  login.value = props.target && state.value.phase === 'checking' && snapshot.prompt?.action === 'report' ? snapshot.prompt : null
})

function clearLogin() {
  if (login.value && identity.getSnapshot().prompt?.action === 'report') {
    identity.cancelLogin()
  }
}

watch(() => props.target, (target) => {
  clearLogin()
  prompt.open(target)
}, { immediate: true })
onUnmounted(() => {
  clearLogin()
  unsubscribe()
  prompt.open(null)
})

const result = computed(() => state.value.phase === 'submitted' || state.value.phase === 'duplicate' ? state.value.phase : null)
const busy = computed(() => navigating.value || state.value.phase === 'checking' || state.value.phase === 'submitting')
const title = computed(() => {
  const target = props.target?.targetType === 'reply' ? '举报回复' : '举报帖子'
  const reason = reportReasons.find(option => option.value === state.value.reason)
  return reason ? `${target} · ${reason.label.replace(/^暴露/, '')}` : target
})
const confirmLabel = computed(() => {
  if (state.value.phase === 'submitting') {
    return '正在提交…'
  }
  if (state.value.error?.retryable === false) {
    return undefined
  }
  return state.value.error ? '重新提交' : '提交举报'
})

async function confirm() {
  const outcome = await prompt.confirm()
  if (!outcome || !props.target) {
    return
  }
  navigating.value = true
  const opened = await openPage({ path: 'pages/moderation/result', query: { result: outcome } }).then(() => true, () => false)
  navigating.value = false
  if (opened) {
    emit('close')
  }
}
</script>

<template>
  <ActionOverlay
    :open="!!target && !result"
    kind="sheet"
    :title="title"
    :bottom-inset="bottomInset"
    :top-inset="topInset"
    :covered="!!login"
    :busy="busy"
    :confirm-label="confirmLabel"
    :confirm-disabled="!state.reason"
    :confirm-tone="state.reason ? 'primary' : 'outline'"
    outline-disabled-confirm
    @close="emit('close')"
    @confirm="confirm"
  >
    <view class="report-reasons" aria-role="radiogroup" aria-label="举报原因">
      <button
        v-for="option in reportReasons"
        :key="option.value"
        class="report-reason"
        :class="{ 'report-reason--selected': state.reason === option.value }"
        aria-role="radio"
        :aria-checked="state.reason === option.value"
        :disabled="busy || state.reasonLocked || state.error?.retryable === false"
        @tap="prompt.select(option.value)"
      >
        <text class="report-reason__label">{{ option.label }}</text>
        <image
          v-if="state.reason === option.value"
          class="report-reason__check"
          src="/features/moderation/check.png"
          mode="aspectFit"
          aria-hidden="true"
        />
      </button>
    </view>
    <view v-if="state.error" class="report-prompt-error" aria-live="polite">{{ state.error.message }}</view>
  </ActionOverlay>

  <IdentityLogin :prompt="login" @login="identity.login" @cancel="identity.cancelLogin" />

  <ActionOverlay
    :open="!!target && !!result && !navigating"
    kind="dialog"
    :title="result === 'submitted' ? '举报已提交' : '已举报过此内容'"
    :description="result === 'submitted' ? '维护者会查看这条举报。' : '这条内容已有你提交的举报记录。'"
    close-label="返回帖子"
    @close="emit('close')"
  />
</template>

<style scoped>
.report-reasons {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 3px;
}

.report-reason {
  box-sizing: border-box;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 48px;
  padding: 9px 15px;
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--ps-color-text);
  text-align: left;
  white-space: normal;
  background: var(--ps-color-neutral);
  border: 0;
  border-radius: 10px;
}

.report-reason[disabled] {
  color: var(--ps-color-text);
}

.report-reason::after {
  border: 0;
}

.report-reason--selected,
.report-reason--selected[disabled] {
  background: var(--ps-color-accent-soft);
}

.report-reason__label {
  min-width: 0;
  overflow-wrap: anywhere;
}

.report-reason__check {
  flex: none;
  width: 21px;
  height: 21px;
}

.report-prompt-error {
  padding: 6px 12px;
  margin-top: 5px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
  border-radius: 10px;
}
</style>
