<script setup lang="ts">
import type { TopicPostSummary } from './public-client'
import { computed } from 'wevu'
import { categoryLabels, formatCommunityTime } from '../community/index'
import CommunityTopicTags from './CommunityTopicTags.vue'

const props = defineProps<{
  post: TopicPostSummary
  coverUrl?: string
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
    <button
      class="community-post-card__entry"
      hover-class="community-post-card__entry--pressed"
      @tap="emit('open', post.postId)"
    >
      <text class="community-post-card__category">{{ categoryLabels[post.category] }}</text>
      <view class="community-post-card__body">
        <view class="community-post-card__copy">
          <text class="community-post-card__title">{{ post.title }}</text>
          <text class="community-post-card__excerpt">{{ post.excerpt }}</text>
        </view>
        <view v-if="post.imageCount" class="community-post-card__media">
          <image v-if="coverUrl" class="community-post-card__cover" :src="coverUrl" mode="aspectFill" lazy-load />
          <text class="community-post-card__image-count">{{ post.imageCount }} 张</text>
        </view>
      </view>
      <view class="community-post-card__meta">
        <text class="community-post-card__author">{{ post.nickname }} · {{ publishedAt }}</text>
        <text class="community-post-card__replies">{{ replyLabel }}</text>
      </view>
    </button>
    <CommunityTopicTags :topics="post.topics" :more-topics="post.moreTopics" @select="emit('topic', $event)" />
  </view>
</template>

<style scoped>
.community-post-card {
  padding: 14px 0 8px;
  border-bottom: 1px solid var(--ps-color-line);
}

.community-post-card__entry {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 0;
  margin: 0;
  font-weight: 400;
  line-height: 21px;
  color: var(--ps-color-text);
  text-align: left;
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
  display: inline-block;
  padding: 2px 7px;
  font-size: 11px;
  line-height: 16px;
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-radius: 4px;
}

.community-post-card__body {
  display: flex;
  gap: 12px;
  align-items: center;
  margin-top: 6px;
}

.community-post-card__copy {
  flex: 1;
  min-width: 0;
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
  margin-top: 4px;
  font-size: 13px;
  color: var(--ps-color-muted);
}

.community-post-card__media {
  position: relative;
  flex: none;
  overflow: hidden;
  background: var(--ps-color-neutral);
  border-radius: 8px;
}

.community-post-card__cover {
  display: block;
  width: 68px;
  height: 68px;
}

.community-post-card__image-count {
  display: block;
  padding: 2px 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}

.community-post-card__cover + .community-post-card__image-count {
  position: absolute;
  right: 3px;
  bottom: 3px;
  border-radius: 4px;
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
</style>
