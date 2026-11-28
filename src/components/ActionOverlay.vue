<script setup lang="ts">
import { computed } from 'wevu'

const props = withDefaults(defineProps<{
  open: boolean
  kind: 'dialog' | 'sheet'
  title: string
  description?: string
  busy?: boolean
  bottomInset?: number
  topInset?: number
  layer?: number
  covered?: boolean
  closeOnBackdrop?: boolean
  closeLabel?: string
  confirmLabel?: string
  confirmDisabled?: boolean
  confirmTone?: 'primary' | 'outline' | 'danger'
  pairedActions?: boolean
}>(), {
  busy: false,
  bottomInset: 0,
  topInset: 0,
  layer: 0,
  covered: false,
  closeOnBackdrop: true,
  confirmDisabled: false,
  confirmTone: 'primary',
  pairedActions: false,
})

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const locked = computed(() => !props.open || props.busy || props.covered)
const showPairedActions = computed(() => !!props.closeLabel && !!props.confirmLabel && (props.kind === 'sheet' || props.pairedActions))
const overlayZIndex = computed(() => 100 + props.layer)
const sheetMaxHeight = computed(() =>
  props.kind === 'sheet' && props.topInset > 20 ? `calc(100% - ${props.topInset}px)` : undefined,
)
const panelPaddingBottom = computed(() =>
  props.kind === 'sheet' ? `calc(10px + ${Math.max(0, props.bottomInset)}px)` : '12px',
)

function requestClose() {
  if (!locked.value) {
    emit('close')
  }
}

function handleBackdropTap() {
  if (props.closeOnBackdrop) {
    requestClose()
  }
}

function requestConfirm() {
  if (!locked.value && !props.confirmDisabled) {
    emit('confirm')
  }
}

function stopPropagation() {}
</script>

<template>
  <root-portal v-if="open">
    <view
      class="action-overlay ps-theme"
      :class="{ 'action-overlay--sheet': kind === 'sheet' }"
      :style="{ zIndex: overlayZIndex }"
      :aria-hidden="covered"
      @tap.stop="stopPropagation"
    >
      <view
        class="action-overlay__backdrop"
        aria-hidden="true"
        @tap.stop="handleBackdropTap"
        @touchmove.stop="stopPropagation"
      />
      <scroll-view
        class="action-overlay__panel"
        :class="{ 'action-overlay__panel--bounded': sheetMaxHeight }"
        :style="{ maxHeight: sheetMaxHeight }"
        aria-role="dialog"
        :aria-label="title"
        :aria-modal="!covered"
        :aria-busy="busy"
        scroll-y
      >
        <view class="action-overlay__inner" :style="{ paddingBottom: panelPaddingBottom }">
          <view class="action-overlay__header">
            <slot name="icon" />
            <text class="action-overlay__title">{{ title }}</text>
            <button
              v-if="kind === 'sheet'"
              class="action-overlay__dismiss"
              aria-label="关闭"
              :disabled="locked"
              @tap.stop="requestClose"
            >
              ×
            </button>
          </view>
          <view class="action-overlay__content">
            <view v-if="description" class="action-overlay__description">
              {{ description }}
            </view>
            <slot />
          </view>
          <view
            v-if="kind === 'dialog' || closeLabel || confirmLabel"
            class="action-overlay__actions"
            :class="{ 'action-overlay__actions--paired': showPairedActions }"
          >
            <button
              v-if="(kind === 'sheet' || showPairedActions) && closeLabel"
              class="action-overlay__button action-overlay__button--outline"
              :disabled="locked"
              @tap.stop="requestClose"
            >
              {{ closeLabel }}
            </button>
            <button
              v-if="confirmLabel"
              class="action-overlay__button"
              :class="`action-overlay__button--${confirmTone}`"
              :disabled="locked || confirmDisabled"
              @tap.stop="requestConfirm"
            >
              {{ confirmLabel }}
            </button>
            <button
              v-if="kind === 'dialog' && !showPairedActions"
              class="action-overlay__button action-overlay__button--outline"
              :disabled="locked"
              @tap.stop="requestClose"
            >
              {{ closeLabel || '关闭' }}
            </button>
          </view>
        </view>
      </scroll-view>
    </view>
  </root-portal>
</template>

<style>
/* root-portal 将弹层移出页面渲染树，遮罩、面板和按钮需要从弹层根节点继承主题变量。 */
@import '../styles/theme.wxss';
</style>

<style scoped>
.action-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.action-overlay--sheet {
  align-items: flex-end;
  padding: 0;
}

.action-overlay__backdrop {
  position: absolute;
  inset: 0;
  background: var(--ps-color-text);
  opacity: 0.45;
}

.action-overlay--sheet .action-overlay__backdrop {
  opacity: 0.37;
}

.action-overlay__panel {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  max-width: 420px;
  max-height: 100%;
  overflow: hidden;
  overscroll-behavior: contain;
  color: var(--ps-color-text);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 20px;
}

.action-overlay__panel--bounded {
  /* 只有 max-height 时，微信 WebView 的内部滚动容器仍按内容撑高，超出面板的列表无法滚到。 */
  display: grid;
  grid-template-rows: minmax(0, 1fr);
}

.action-overlay__inner {
  padding: 15px 16px 12px;
}

.action-overlay--sheet .action-overlay__panel {
  max-width: none;
  max-height: calc(100% - 20px);
  border: 0;
  border-radius: 20px 20px 0 0;
}

.action-overlay--sheet .action-overlay__inner {
  padding: 12px 20px 10px;
}

.action-overlay__header {
  display: flex;
  gap: 11px;
  align-items: center;
  min-height: 39px;
}

.action-overlay__title {
  flex: 1;
  min-width: 0;
  font-size: 19px;
  font-weight: 700;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.action-overlay--sheet .action-overlay__title {
  font-size: 23px;
}

.action-overlay__content {
  margin-top: 8px;
}

.action-overlay--sheet .action-overlay__content {
  margin-top: 12px;
}

.action-overlay__description {
  font-size: 14px;
  line-height: 1.5;
  color: var(--ps-color-muted);
  overflow-wrap: anywhere;
}

.action-overlay:not(.action-overlay--sheet) .action-overlay__description {
  display: flex;
  align-items: center;
  min-height: 71px;
}

.action-overlay__actions {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 16px;
}

.action-overlay__actions--paired {
  flex-flow: row wrap;
  gap: 8px 16px;
}

.action-overlay__dismiss,
.action-overlay__button {
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-weight: 700;
  line-height: 1.4;
}

.action-overlay__dismiss::after,
.action-overlay__button::after {
  border: 0;
}

.action-overlay__dismiss {
  flex: 0 0 44px;
  height: 44px;
  padding: 0;
  font-size: 23px;
  color: var(--ps-color-text);
  background: var(--ps-color-neutral);
  border-radius: 22px;
}

.action-overlay__button {
  box-sizing: border-box;
  width: 100%;
  min-height: 44px;
  padding: 8px 12px;
  font-size: 14px;
  overflow-wrap: anywhere;
  white-space: normal;
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.action-overlay__actions--paired .action-overlay__button {
  flex: 1 1 100px;
  min-width: 0;
}

.action-overlay__button--primary {
  min-height: 46px;
  color: var(--ps-color-on-primary);
  background: var(--ps-color-primary);
  border-color: var(--ps-color-primary);
}

.action-overlay__button--outline {
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
}

.action-overlay__button--danger {
  color: var(--ps-color-alert);
  background: var(--ps-color-surface);
}

.action-overlay__button[disabled],
.action-overlay__dismiss[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
  border-color: var(--ps-color-line);
}
</style>
