<script setup lang="ts">
import type { ImageReadScope } from './read.ts'
import { computed, onDetached, onHide, onShow, watch } from 'wevu'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { useCommunityImageGroup } from './read-runtime.ts'

const props = defineProps<{
  postId: string
  imageId?: string
  count: number
  revision?: number
  mine?: boolean
  paused?: boolean
}>()
const emit = defineEmits<{ open: [postId: string] }>()
const group = useCommunityImageGroup()
const tile = computed(() => group.tiles.value[0])
let visible = true
// 本人封面与取图共用同一身份实例；没有可信装配时本人封面不加载，与图票能力一致。
const identity = hubCommunityRuntime?.identity
const ownerToken = props.mine ? identity?.currentCredential()?.sessionToken : undefined
const unsubscribe = props.mine && identity?.subscribe(() => {
  if (identity.currentCredential()?.sessionToken !== ownerToken) {
    group.leave()
  }
})

function load() {
  const { postId, imageId, revision, mine, paused } = props
  const scope: ImageReadScope | undefined = mine
    ? (ownerToken && identity?.currentCredential()?.sessionToken === ownerToken ? { view: 'mine', sessionToken: ownerToken } : undefined)
    : { view: 'public' }
  group.setSource(visible && !paused && imageId && scope ? { postId, imageIds: [imageId], revision, scope } : undefined)
}

function activate() {
  if (tile.value?.status === 'failed') {
    void group.open(tile.value.imageId)
  }
  else {
    emit('open', props.postId)
  }
}

function failedToRender() {
  if (tile.value?.path) {
    group.failedToRender({ imageId: tile.value.imageId, path: tile.value.path })
  }
}

watch(() => [props.postId, props.imageId, props.revision, props.paused], load, { immediate: true })
onHide(() => {
  visible = false
  group.leave()
})
onShow(() => {
  visible = true
  load()
})
onDetached(() => {
  group.leave()
  if (unsubscribe) {
    unsubscribe()
  }
})
</script>

<template>
  <button
    class="post-cover"
    :class="{ 'post-cover--mine': mine }"
    :aria-label="tile?.status === 'failed' ? '重试首图' : `查看帖子，${count} 张图片`"
    @tap.stop="activate"
  >
    <image v-if="tile?.path" class="post-cover__image" :src="tile.path" mode="aspectFill" @error="failedToRender" />
    <text v-else-if="tile?.status === 'failed'" class="post-cover__retry">重试</text>
    <text v-if="!mine" class="post-cover__count">{{ count }} 张</text>
  </button>
</template>

<style scoped>
.post-cover {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: min(98px, 28vw);
  height: min(98px, 28vw);
  padding: 0;
  margin: 0;
  overflow: hidden;
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.post-cover--mine {
  width: min(84px, 26vw);
  height: min(88px, 27vw);
}

.post-cover::after {
  border: 0;
}

.post-cover__image {
  display: block;
  width: 100%;
  height: 100%;
}

.post-cover__retry {
  font-size: 13px;
  font-weight: 600;
  color: var(--ps-color-accent);
}

.post-cover__count {
  position: absolute;
  right: 5px;
  bottom: 5px;
  padding: 2px 10px;
  font-size: 11px;
  line-height: 19px;
  color: var(--ps-color-on-primary);
  background: var(--ps-color-text);
  border-radius: 999px;
}
</style>
