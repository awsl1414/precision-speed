import type { CommunityActor, PostRecord, PublicationScan } from '../community/contracts.ts'

export interface TopicRecord {
  readonly topicId: string
  readonly name: string
  readonly normalizedName: string
  readonly publicPostCount: number
  readonly discoverable: boolean
}

export interface TopicLink {
  readonly topicId: string
  readonly postId: string
  readonly publishedAtMs: number
}

export interface TopicLookup {
  getTopic: (topicId: string) => Promise<TopicRecord | null>
}

export interface TopicNameProbe {
  match: 'prefix' | 'contains'
  normalizedQuery: string
  limit: number
  maxExamined: number
}

export interface TopicLinkPage {
  links: readonly TopicLink[]
  hasMore: boolean
}

export interface TopicReadStore extends TopicLookup {
  getTopics: (topicIds: readonly string[]) => Promise<ReadonlyMap<string, TopicRecord>>
  getPosts: (postIds: readonly string[]) => Promise<ReadonlyMap<string, PostRecord>>
  probeTopicNames: (query: TopicNameProbe) => Promise<
    { status: 'ok', topicIds: readonly string[], hasMore: boolean } | { status: 'budgetExceeded' }
  >
  scanRecentTopicLinks: (query: { asOfMs: number, after: TopicLink | null, limit: number }) => Promise<TopicLinkPage>
  scanTopicLinks: (query: PublicationScan & { topicId: string }) => Promise<TopicLinkPage>
}

export interface TopicTransaction extends TopicLookup {
  getTopicLink: (topicId: string, postId: string) => Promise<TopicLink | null>
  putTopic: (topic: TopicRecord) => Promise<void>
  putTopicLink: (link: TopicLink) => Promise<void>
  deleteTopicLink: (topicId: string, postId: string) => Promise<void>
}

export interface TopicReadDependencies {
  store: TopicReadStore
  getPostImages?: (post: PostRecord) => Promise<readonly string[] | null>
  now: () => number
  cursorSigningKey: Uint8Array
}

export interface TopicReviewDependencies {
  store: TopicLookup
  reviewTopicName: (actor: CommunityActor, text: string) => Promise<'pass' | 'rejected' | 'unavailable'>
}

export type TopicPostVersion = Pick<PostRecord, 'postId' | 'ownerId' | 'revision'>
export type PublishedTopicPost = PostRecord & { state: 'published', publishedAtMs: number }
