<script setup lang="ts">
import type { DraftTopicSelection } from './draft-topics'
import type { TopicSearchState } from './topic-search'
import { computed, onUnmounted, ref, shallowRef, watch } from 'wevu'
import { isUnicodeWhitespace, validateTopicName } from '../../../shared/community/topic-name'
import ActionOverlay from '../../components/ActionOverlay.vue'
import { createCommunityTopic, onTopicBindingChange, searchCommunityTopics, selectCommunityTopic } from './public-runtime'
import { createTopicSearch } from './topic-search'

const props = defineProps<{
  initialQuery: string
  focusSearch: boolean
  bottomInset: number
  topInset: number
}>()
const emit = defineEmits<{
  close: []
  select: [topic: DraftTopicSelection]
}>()

const query = ref('')
const state = shallowRef<TopicSearchState>({ status: 'idle' })
const search = createTopicSearch(searchCommunityTopics, (next) => {
  state.value = next
})
let searchTimer: ReturnType<typeof setTimeout> | undefined

const name = computed(() => validateTopicName(query.value))
const recent = computed(() => {
  const compact = Array.from(query.value).filter(character => !isUnicodeWhitespace(character)).join('')
  return compact === '' || compact === '#'
})
const partialName = computed(() => !name.value.ok && name.value.reason !== 'characters' && validateTopicName(`${query.value} a`).ok)
const nameError = computed(() => {
  const validation = name.value
  if (recent.value || validation.ok) {
    return ''
  }
  switch (validation.reason) {
    case 'required': return '话题名至少包含一个文字或数字。'
    case 'characters': return '话题名可使用文字、数字、空格和连字符。'
    case 'length': return partialName.value ? '话题名至少 2 个字。' : '话题名最多 20 个字。'
  }
})

const ready = computed(() => state.value.status === 'ready')
const failed = computed(() => state.value.status === 'error')
const searching = computed(() => (recent.value || name.value.ok || partialName.value) && !ready.value && !failed.value)
const items = computed(() => state.value.status === 'ready' ? state.value.result.items : [])
const exactId = computed(() => state.value.status === 'ready' ? state.value.result.exactTopicId : undefined)
const exactTopic = computed(() => items.value.find(item => item.topicId === exactId.value))
const resultsLabel = computed(() => recent.value ? '近期话题' : '搜索结果')
const resultRows = computed(() => items.value.filter(item => item.topicId !== exactId.value))
// 新话题只依赖本地名称校验，不依赖搜索回包：输入 "路由器" 时按钮应立刻稳定出现，
// 不能等结果回来才从「正在搜索」切到「创建」再闪一下。同名的搜索结论仅用于阻止重复创建。
const candidate = computed(() => recent.value || !name.value.ok ? '' : name.value.displayName)
// 搜索回包仍是上一段输入时，不能据此断言「暂无同名话题」。
const pending = computed(() => state.value.query !== undefined && state.value.query !== query.value)
const mayCreate = computed(() => !!candidate.value && !exactTopic.value && (ready.value || searching.value))
const emptyRecent = computed(() => ready.value && recent.value && items.value.length === 0)
const emptySearch = computed(() => ready.value && !recent.value && !exactId.value && !candidate.value && items.value.length === 0)

function setQuery(value: string) {
  query.value = value
  clearTimeout(searchTimer)
  search.clear()
  if (recent.value || name.value.ok || partialName.value) {
    searchTimer = setTimeout(() => void search.search(recent.value ? undefined : value), value ? 180 : 0)
  }
}

watch(() => props.initialQuery, setQuery, { immediate: true })
const unsubscribe = onTopicBindingChange(() => {
  clearTimeout(searchTimer)
  search.clear()
  if (recent.value || name.value.ok || partialName.value) {
    state.value = { status: 'error', code: 'UNAVAILABLE' }
  }
})
onUnmounted(() => {
  unsubscribe()
  clearTimeout(searchTimer)
  search.clear()
})

function close() {
  clearTimeout(searchTimer)
  search.clear()
  emit('close')
}

function retry() {
  void search.search(recent.value ? undefined : query.value)
}

function selectTopic(topicId?: string) {
  // 新建只需本段输入的名称，不要求搜索已回包；已有话题仍要求本段查询已就绪。
  // 迟到回包由 `selectCommunityTopic` 用 result 与 query 的绑定关系拒绝，不会选到旧查询的结果。
  const current = state.value
  if (topicId !== undefined) {
    if (current.status !== 'ready') {
      return
    }
  }
  else if (!mayCreate.value) {
    return
  }
  const selection = topicId !== undefined && current.status === 'ready'
    ? selectCommunityTopic(current.result, topicId)
    : createCommunityTopic(query.value)
  if (selection) {
    emit('select', selection)
  }
}
</script>

<template>
  <ActionOverlay
    open
    kind="sheet"
    long-content
    title="关联话题"
    dismiss-label="关闭"
    :bottom-inset="bottomInset"
    :top-inset="topInset"
    @close="close"
  >
    <view class="topic-search">
      <text class="topic-search__hash">#</text>
      <input
        class="topic-search__input"
        aria-label="搜索已有话题或输入新名称"
        placeholder="搜索已有话题或输入新名称"
        :value="query"
        :focus="focusSearch"
        :maxlength="-1"
        confirm-type="search"
        @input="setQuery($event.detail.value)"
      >
    </view>

    <view v-if="nameError">
      <text class="topic-picker__error" role="alert">{{ nameError }}</text>
      <button class="community-primary topic-picker__full" disabled>创建话题</button>
    </view>
    <!-- 已有结果时不再提示「正在搜索」，避免列表上方的内容反复伸缩。 -->
    <text v-if="searching && !items.length && !exactTopic" class="topic-picker__hint">正在搜索话题…</text>
    <view v-if="failed">
      <text class="topic-picker__error" role="alert">暂时无法搜索话题。</text>
      <button class="community-primary topic-picker__full" @tap="retry">
        重试搜索
      </button>
    </view>

    <text v-if="emptyRecent" class="topic-picker__hint">暂无近期话题。你可以输入名称创建话题。</text>
    <text v-if="emptySearch" class="topic-picker__hint">暂无匹配话题。</text>
    <view v-if="exactTopic">
      <text class="topic-picker__hint">已有同名话题</text>
      <button class="community-primary topic-picker__full" @tap="selectTopic(exactTopic.topicId)">
        使用 #{{ exactTopic.name }}
      </button>
    </view>
    <view v-if="resultRows.length">
      <text class="topic-picker__hint">{{ resultsLabel }}</text>
      <button
        v-for="row in resultRows"
        :key="row.topicId"
        class="topic-picker__row"
        :aria-label="`添加 #${row.name}`"
        @tap="selectTopic(row.topicId)"
      >
        <text class="topic-picker__name">#{{ row.name }}</text>
        <text class="topic-picker__action">添加</text>
      </button>
    </view>
    <!-- 创建入口始终跟随本地名称渲染，不随搜索状态挂载/卸载；只有确认同名时才让位给「使用已有话题」。 -->
    <view v-if="mayCreate">
      <text class="topic-picker__hint">{{ pending ? '可创建新话题' : '暂无同名话题' }}</text>
      <button class="community-primary topic-picker__full" @tap="selectTopic()">
        创建 #{{ candidate }}
      </button>
      <text class="topic-picker__hint">帖子公开后，其他人才能找到这个话题。</text>
    </view>
  </ActionOverlay>
</template>

<style scoped>
@import '../community/read.wxss';

.topic-search {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 0 12px;
  background: var(--ps-color-neutral);
  border-radius: 10px;
}

.topic-search__hash {
  font-weight: 700;
  color: var(--ps-color-accent);
}

.topic-search__input {
  flex: 1;
  min-width: 0;
  min-height: 49px;
  font-size: 14px;
}

.topic-picker__hint,
.topic-picker__error {
  display: block;
  margin: 10px 0 6px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.topic-picker__error {
  color: var(--ps-color-alert);
}

.topic-picker__full,
.topic-picker__row {
  box-sizing: border-box;
  width: 100%;
}

/* 整行按钮的文案居中（Figma 12:18009 / 12:18992）；行内「添加」另有右对齐布局。 */
.topic-picker__full {
  text-align: center;
}

.topic-picker__full[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}

.topic-picker__row {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  padding: 8px 12px;
  margin: 6px 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--ps-color-text);
  text-align: left;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.topic-picker__row::after {
  border: 0;
}

.topic-picker__name {
  min-width: 0;
  overflow-wrap: anywhere;
}

.topic-picker__action {
  flex: none;
  color: var(--ps-color-accent);
}
</style>
