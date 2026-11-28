<script setup lang="ts">
import type { HistoryDeleteConfirmation } from '../index'
import { computed } from 'wevu'
import ActionOverlay from '../../../components/ActionOverlay.vue'

const props = defineProps<{
  confirmation: HistoryDeleteConfirmation
  busy: boolean
  bottomInset: number
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

const title = computed(() => props.confirmation === 'withdraw' ? '删除并撤回' : '删除测速记录')
const description = computed(() => props.confirmation === 'withdraw'
  ? '这条成绩已公开。确认后将移除本机记录，并同步撤回公开成绩。'
  : '删除后，这条记录将从当前设备的测速历史中移除。')
const confirmLabel = computed(() => props.confirmation === 'withdraw' ? '删除并撤回' : '删除记录')
</script>

<template>
  <ActionOverlay
    open
    kind="sheet"
    :title="title"
    :description="description"
    :busy="busy"
    :bottom-inset="bottomInset"
    close-label="取消"
    :confirm-label="confirmLabel"
    confirm-tone="danger"
    @close="emit('close')"
    @confirm="emit('confirm')"
  />
</template>
