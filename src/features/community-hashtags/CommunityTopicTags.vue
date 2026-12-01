<script setup lang="ts">
import type { TopicReference } from './hub-topic-contract'
import { computed } from 'wevu'

const props = defineProps<{
  topics: readonly TopicReference[]
  moreTopics?: number | false
  remainingTopicCount?: number
}>()

const emit = defineEmits<{
  select: [topicId: string]
}>()

const overflow = computed(() => props.remainingTopicCount ?? props.moreTopics)
const overflowLabel = computed(() => `还有 ${overflow.value} 个话题`)
</script>

<template>
  <view v-if="topics.length" class="topic-tags" aria-label="关联话题">
    <button
      v-for="topic in topics"
      :key="topic.topicId"
      class="topic-tags__button"
      hover-class="topic-tags__button--pressed"
      @tap.stop="emit('select', topic.topicId)"
    >
      <text class="topic-tags__label">#{{ topic.name }}</text>
    </button>
    <text v-if="overflow" class="topic-tags__more" :aria-label="overflowLabel">
      +{{ overflow }}
    </text>
  </view>
</template>

<style scoped>
.topic-tags {
  display: flex;
  flex-wrap: wrap;
  column-gap: 6px;
  align-items: center;
}

.topic-tags__button {
  display: flex;
  align-items: center;
  width: fit-content;
  min-width: 0;
  max-width: 100%;
  min-height: 44px;
  padding: 6px 12px;
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--ps-color-accent);
  text-align: left;
  white-space: normal;
  background: transparent;
}

.topic-tags__button::after {
  border: 0;
}

.topic-tags__label,
.topic-tags__more {
  box-sizing: border-box;
  overflow-wrap: anywhere;
}

.topic-tags__button--pressed {
  background: var(--ps-color-accent-soft);
}

.topic-tags__more {
  padding: 0 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-accent);
}
</style>
