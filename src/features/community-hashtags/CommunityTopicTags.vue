<script setup lang="ts">
import type { TopicReference } from '../../../shared/cloud/topics'
import { computed } from 'wevu'

const props = defineProps<{
  topics: readonly TopicReference[]
  moreTopics?: number | false
}>()

const emit = defineEmits<{
  select: [topicId: string]
}>()

const overflowLabel = computed(() => `还有 ${props.moreTopics} 个话题`)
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
    <text v-if="moreTopics" class="topic-tags__more" :aria-label="overflowLabel">
      +{{ moreTopics }}
    </text>
  </view>
</template>

<style scoped>
.topic-tags {
  display: flex;
  flex-wrap: wrap;
  column-gap: 8px;
  align-items: center;
}

.topic-tags__button {
  display: flex;
  align-items: center;
  width: auto;
  min-width: 0;
  max-width: 100%;
  min-height: 44px;
  padding: 0;
  margin: 0;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--ps-color-accent);
  background: transparent;
}

.topic-tags__button::after {
  border: 0;
}

.topic-tags__label,
.topic-tags__more {
  box-sizing: border-box;
  padding: 3px 8px;
  overflow-wrap: anywhere;
  background: var(--ps-color-accent-soft);
  border-radius: 8px;
}

.topic-tags__button--pressed {
  background: var(--ps-color-accent-soft);
}

.topic-tags__more {
  font-size: 12px;
  line-height: 18px;
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
