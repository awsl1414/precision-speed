import type { CloudPageV1, CloudRequestV1, CloudResponseV1 } from './index.ts'

export type TopicSubmission = { topicId: string } | { name: string }

export interface TopicReference {
  readonly topicId: string
  readonly name: string
}

export interface PublicTopic extends TopicReference {
  readonly publicPostCount: number
}

export interface TopicPostSummary {
  postId: string
  category: 'networkExperience' | 'broadbandPlan'
  title: string
  excerpt: string
  nickname: string
  publishedAtMs: number
  replyCount: number
  topics: readonly TopicReference[]
  moreTopics: false | number
  imageCount: number
  coverImageId?: string
  mine?: true
}

export interface TopicInputByOperation {
  'community.topicSearch': { query?: string, limit?: number }
  'community.topicPosts': { topicId: string, cursor?: string, limit?: number }
}

export interface TopicDataByOperation {
  'community.topicSearch': { items: PublicTopic[], exactTopicId?: string }
  'community.topicPosts': CloudPageV1<TopicPostSummary> & { topic: PublicTopic }
}

export type TopicOperation = keyof TopicInputByOperation
export type TopicRequestV1<Operation extends TopicOperation = TopicOperation> = {
  [Op in Operation]: CloudRequestV1<Op, TopicInputByOperation[Op]> & { mutation?: never }
}[Operation]
export type TopicResponseV1<Operation extends TopicOperation = TopicOperation>
  = CloudResponseV1<TopicDataByOperation[Operation]>
