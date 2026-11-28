<script setup lang="ts">
import type { TopicPostSummary } from './public-client'
import { computed } from 'wevu'
import CommunityPostCover from '../community-media/CommunityPostCover.vue'
import { categoryLabels, formatCommunityTime } from '../community/index'
import CommunityTopicTags from './CommunityTopicTags.vue'

const props = defineProps<{
  post: TopicPostSummary
  pauseCover?: boolean
  coverRevision?: number
}>()

const emit = defineEmits<{
  open: [postId: string]
  topic: [topicId: string]
}>()

const publishedAt = computed(() => formatCommunityTime(props.post.publishedAtMs))
const replyLabel = computed(() => props.post.replyCount === 0 ? '暂无回复' : `${props.post.replyCount} 条回复`)
</script>

<template>
  <view class="community-post-card">
    <view class="community-post-card__row">
      <button
        class="community-post-card__entry"
        hover-class="community-post-card__entry--pressed"
        @tap="emit('open', post.postId)"
      >
        <text class="community-post-card__category">{{ categoryLabels[post.category] }}</text>
        <view class="community-post-card__copy">
          <text class="community-post-card__title">{{ post.title }}</text>
          <text class="community-post-card__excerpt">{{ post.excerpt }}</text>
        </view>
        <view class="community-post-card__meta">
          <text class="community-post-card__author">{{ post.nickname }} · {{ publishedAt }}</text>
          <text class="community-post-card__replies" :class="{ 'community-post-card__replies--icon': !post.imageCount }">{{ replyLabel }}</text>
        </view>
      </button>
      <CommunityPostCover
        v-if="post.imageCount"
        :post-id="post.postId"
        :image-id="post.coverImageId"
        :count="post.imageCount"
        :revision="coverRevision"
        :paused="pauseCover"
        @open="emit('open', $event)"
      />
    </view>
    <CommunityTopicTags :topics="post.topics" :more-topics="post.moreTopics" @select="emit('topic', $event)" />
  </view>
</template>

<style scoped>
.community-post-card {
  padding: 20px 0 10px;
  border-bottom: 1px solid var(--ps-color-line);
}

.community-post-card__entry {
  box-sizing: border-box;
  display: block;
  flex: 1;
  width: 0;
  min-width: 0;
  min-height: 44px;
  padding: 0;
  margin: 0;
  font-weight: 400;
  line-height: 21px;
  color: var(--ps-color-text);
  text-align: left;
  white-space: normal;
  background: transparent;
  border-radius: 0;
}

.community-post-card__entry::after {
  border: 0;
}

.community-post-card__entry--pressed {
  background: var(--ps-color-accent-soft);
}

.community-post-card__category {
  display: block;
  font-size: 11px;
  line-height: 18px;
  color: var(--ps-color-muted);
}

.community-post-card__row {
  display: flex;
  gap: 12px;
  align-items: center;
}

.community-post-card__copy {
  margin-top: 6px;
}

.community-post-card__title,
.community-post-card__excerpt {
  display: block;
  overflow-wrap: anywhere;
}

.community-post-card__title {
  font-size: 17px;
  font-weight: 700;
  line-height: 24px;
}

.community-post-card__excerpt {
  min-height: 38px;
  margin-top: 8px;
  font-size: 13px;
  color: var(--ps-color-muted);
}

.community-post-card__meta {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
  margin-top: 10px;
  font-size: 11px;
  color: var(--ps-color-muted);
}

.community-post-card__author {
  min-width: 0;
  overflow-wrap: anywhere;
}

.community-post-card__replies {
  flex: none;
}

.community-post-card__replies--icon {
  display: flex;
  gap: 8px;
  align-items: center;
}

.community-post-card__replies--icon::before {
  width: 14px;
  height: 14px;
  content: '';
  background: url('../community/status-discussion.svg') center / contain no-repeat;
}
</style>
