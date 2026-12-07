<script setup lang="ts">
import type { CommunityMediaSnapshot, MediaUploadCause } from './contracts.ts'
import { computed } from 'wevu'
import { COMMUNITY_MAX_IMAGES } from './selection.ts'

const props = defineProps<{
  snapshot: CommunityMediaSnapshot
  disabled: boolean
  selectionMessages: readonly string[]
  boundPaths?: Readonly<Record<string, string>>
  restrictChanges?: boolean
}>()
const emit = defineEmits<{ add: [], preview: [localImageId: string] }>()
const rows = computed(() => props.snapshot.images.map((image, index) => ({
  ...image,
  path: image.status === 'bound' ? props.boundPaths?.[image.imageId] : image.path,
  cover: index === 0,
  position: index + 1,
  label: image.status === 'bound' && image.issue
    ? '未通过'
    : image.status === 'failed' ? '上传失败' : image.status === 'uploading' ? '上传中' : image.status === 'uploaded' ? '已上传' : '',
})))
const failed = computed(() => rows.value.filter(image => image.status === 'failed'))

// 失败提示按「用户能不能行动」分开写：对不可行动的失败给「重试」是虚假建议。
// 分类由平台层在抛错时定下；缺失（未映射）按可重试处理，不凭猜收走恢复手段。
const FAILURE_NOTES: Record<MediaUploadCause, string> = {
  'not-signed-in': '请先登录后再上传图片。',
  'retryable': '可以重试失败的图片，或在预览中移除。',
  'rejected': '这张图无法上传（格式或大小不合适），可更换或移除。',
  'unavailable': '当前版本未开启配图功能。',
  'fault': '上传失败，请反馈。',
}
// 按分类去重，同一原因只说一次；不可重试的原因不并入「重试」那句。
const failureNotes = computed(() => {
  const notes: string[] = []
  for (const row of failed.value) {
    const cause: MediaUploadCause = row.status === 'failed' && row.cause !== undefined ? row.cause : 'retryable'
    const note = FAILURE_NOTES[cause]
    if (!notes.includes(note)) {
      notes.push(note)
    }
  }
  return notes
})
const rejected = computed(() => rows.value.filter(image => image.status === 'bound' && image.issue))
</script>

<template>
  <view class="compose-images">
    <view class="compose-images__header">
      <text class="compose-images__label">图片</text>
      <text class="compose-images__hint">{{ rows.length }} / {{ COMMUNITY_MAX_IMAGES }}</text>
    </view>
    <view v-if="rows.length" class="compose-images__grid">
      <button
        v-for="row in rows"
        :key="row.localImageId"
        class="compose-images__tile"
        :aria-label="`预览第 ${row.position} 张图片 ${row.cover ? '首图' : ''} ${row.label}`"
        :disabled="disabled"
        @tap="emit('preview', row.localImageId)"
      >
        <image v-if="row.path" class="compose-images__thumbnail" :src="row.path" mode="aspectFill" />
        <view class="compose-images__badges">
          <text v-if="row.cover" class="compose-images__badge">首图</text>
          <text
            v-if="row.label"
            class="compose-images__badge"
            :class="{ 'compose-images__badge--failed': row.status === 'failed' || row.label === '未通过', 'compose-images__badge--uploaded': row.status === 'uploaded' }"
          >
            {{ row.label }}
          </text>
        </view>
      </button>
    </view>
    <view v-if="snapshot.status === 'uploading'" class="compose-images__progress" aria-role="status">
      <text class="compose-images__label">已上传 {{ snapshot.uploadedCount }} / {{ rows.length }} 张</text>
      <progress :percent="snapshot.uploadedCount * 100 / rows.length" activeColor="#087185" stroke-width="5" border-radius="3" />
      <text class="compose-images__hint">上传完成后会提交图片审核。</text>
    </view>
    <view v-else>
      <view v-if="failed.length" class="compose-images__notice" role="alert">
        <text v-for="row in failed" :key="row.localImageId" class="compose-images__notice-line">
          第 {{ row.position }} 张图上传失败，草稿已保留。
        </text>
        <text v-for="note in failureNotes" :key="note" class="compose-images__notice-line">{{ note }}</text>
      </view>
      <view v-if="rejected.length" class="compose-images__notice" role="alert">
        <text v-for="row in rejected" :key="row.localImageId" class="compose-images__notice-line">
          第 {{ row.position }} 张图片未通过审核。
        </text>
        <text class="compose-images__notice-line">移除或更换问题图片后，可重新提交。</text>
      </view>
      <button
        v-if="!restrictChanges && snapshot.remaining"
        class="compose-images__add"
        :class="{ 'compose-images__add--compact': rows.length }"
        :disabled="disabled"
        @tap="emit('add')"
      >
        <text class="compose-images__plus" aria-hidden="true">＋</text>
        {{ snapshot.status === 'selecting' ? '正在检查图片…' : rows.length ? '继续添加' : '添加图片' }}
      </button>
      <text v-else-if="!restrictChanges" class="compose-images__hint">已选满 9 张，移除后可以继续添加。</text>
      <view v-if="selectionMessages.length" class="compose-images__notice compose-images__notice--selection" role="alert">
        <text v-for="message in selectionMessages" :key="message" class="compose-images__notice-line">{{ message }}</text>
      </view>
      <text v-if="snapshot.remaining" class="compose-images__hint">发图前请遮盖账号、手机号等个人信息。</text>
    </view>
  </view>
</template>

<style scoped>
.compose-images {
  margin-top: 12px;
}

.compose-images__header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 8px;
}

.compose-images__label {
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.compose-images__hint {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-images__grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}

.compose-images__tile {
  position: relative;
  width: 100%;
  height: 0;
  min-height: 44px;
  padding: 0 0 92%;
  margin: 0;
  overflow: hidden;
  background: var(--ps-color-panel);
  border-radius: 10px;
}

.compose-images__thumbnail {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.compose-images__badges {
  position: absolute;
  right: 4px;
  bottom: 5px;
  left: 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
}

.compose-images__badge {
  padding: 1px 6px;
  font-size: 11px;
  font-weight: 700;
  line-height: 18px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border-radius: 6px;
}

.compose-images__badge--failed {
  color: var(--ps-color-alert);
  background: var(--ps-color-alert-soft);
}

.compose-images__badge--uploaded {
  color: var(--ps-color-positive);
  background: var(--ps-color-positive-soft);
}

.compose-images__add {
  box-sizing: border-box;
  display: flex;
  gap: 12px;
  align-items: center;
  width: 100%;
  min-height: 64px;
  padding: 8px 12px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px dashed var(--ps-color-outline);
  border-radius: 10px;
}

.compose-images__add--compact {
  gap: 4px;
  width: fit-content;
  min-height: 44px;
  border-color: var(--ps-color-line);
  border-style: solid;
}

.compose-images__tile::after,
.compose-images__add::after {
  border: 0;
}

.compose-images__plus {
  flex: none;
  min-width: 39px;
  font-size: 24px;
  line-height: 39px;
  text-align: center;
  background: var(--ps-color-accent-soft);
  border-radius: 8px;
}

.compose-images__add--compact .compose-images__plus {
  min-width: 16px;
  font-size: 17px;
  line-height: 24px;
  background: transparent;
}

.compose-images__notice,
.compose-images__progress {
  padding: 8px 12px;
  margin: 8px 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-alert);
  background: var(--ps-color-alert-soft);
  border-radius: 8px;
}

.compose-images__notice-line {
  display: block;
}

.compose-images__notice--selection {
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
}

.compose-images__progress {
  color: var(--ps-color-accent);
  background: var(--ps-color-panel);
}
</style>
