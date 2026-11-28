import type { PublishedTopicPost, TopicApproval, TopicLink, TopicNameProbe, TopicReadStore, TopicRecord, TopicReviewDependencies, TopicTransaction } from '../../server/modules/community-topics/index.ts'
import type { PostRecord } from '../../server/modules/community/contracts.ts'
import { Buffer } from 'node:buffer'
import { attachPublicTopics, createCommunityTopicService, parseTopicSelections, prepareTopicSubmission, removePublicTopics, topicLinkIdFor } from '../../server/modules/community-topics/index.ts'

export const startMs = 1_800_000_000_000
export const author = { userId: 'private-author', nickname: '作者' }
export const signingKey = new Uint8Array(32).fill(28)

export function post(postId: string, publishedAtMs = startMs, category: PostRecord['category'] = 'networkExperience'): PublishedTopicPost {
  return {
    postId,
    ownerId: author.userId,
    nickname: author.nickname,
    category,
    state: 'published',
    revision: 1,
    title: '体验',
    body: '详细描述',
    submittedAtMs: publishedAtMs - 10,
    publishedAtMs,
    replyCount: 0,
  }
}

function compareText(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

export function compareRecentLinks(a: TopicLink, b: TopicLink): number {
  return b.publishedAtMs - a.publishedAtMs || compareText(a.topicId, b.topicId) || compareText(a.postId, b.postId)
}

function selectById<T>(source: ReadonlyMap<string, T>, keys: readonly string[]): ReadonlyMap<string, T> {
  return new Map([...source].filter(([key]) => keys.includes(key)))
}

interface TestTransaction extends TopicTransaction {
  getPost: (postId: string) => PostRecord | null
  putPost: (value: PostRecord) => void
}

export function fixture(options: {
  reviewTopicName?: TopicReviewDependencies['reviewTopicName']
  wrapStore?: (store: TopicReadStore) => TopicReadStore
} = {}) {
  let time = startMs
  let revision = 0
  let transactionConflicts = 0
  let data = {
    topics: new Map<string, TopicRecord>(),
    posts: new Map<string, PostRecord>(),
    links: new Map<string, TopicLink>(),
  }
  const reviewCalls: string[] = []
  const probes: TopicNameProbe[] = []
  const store: TopicReadStore = {
    async getTopic(topicId) {
      return data.topics.get(topicId) ?? null
    },
    async getTopics(keys) {
      return selectById(data.topics, keys)
    },
    async getPosts(keys) {
      return selectById(data.posts, keys)
    },
    async probeTopicNames(query) {
      probes.push(query)
      const { match, normalizedQuery, limit, maxExamined } = query
      const ordered = [...data.topics.values()].filter(topic => topic.discoverable && topic.normalizedName !== normalizedQuery).filter(topic => match === 'contains' || topic.normalizedName.startsWith(normalizedQuery)).sort((a, b) => compareText(a.normalizedName, b.normalizedName) || compareText(a.topicId, b.topicId))
      const topicIds: string[] = []
      for (const [index, { normalizedName, topicId }] of ordered.entries()) {
        if (index === maxExamined) {
          return { status: 'budgetExceeded' }
        }
        if (match === 'contains' && (normalizedName.startsWith(normalizedQuery) || !normalizedName.includes(normalizedQuery))) {
          continue
        }
        if (topicIds.length === limit) {
          return { status: 'ok', topicIds, hasMore: true }
        }
        topicIds.push(topicId)
      }
      return { status: 'ok', topicIds, hasMore: false }
    },
    async scanRecentTopicLinks({ asOfMs, after, limit }) {
      const links = [...data.links.values()]
        .filter(link => link.publishedAtMs <= asOfMs && (!after || compareRecentLinks(link, after) > 0))
        .sort(compareRecentLinks)
      return { links: links.slice(0, limit), hasMore: links.length > limit }
    },
    async scanTopicLinks({ topicId, asOfMs, after, limit }) {
      const links = [...data.links.values()].filter(link => link.topicId === topicId && link.publishedAtMs <= asOfMs
        && (!after || link.publishedAtMs < after[0] || (link.publishedAtMs === after[0] && compareText(link.postId, after[1]) < 0))).sort((a, b) => b.publishedAtMs - a.publishedAtMs || compareText(b.postId, a.postId))
      return { links: links.slice(0, limit), hasMore: links.length > limit }
    },
  }

  async function transact<T>(work: (tx: TestTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const start = revision
      const draft = { topics: new Map(data.topics), posts: new Map(data.posts), links: new Map(data.links) }
      const result = await work({
        async getTopic(topicId) { return draft.topics.get(topicId) ?? null },
        async getTopicLink(topicId, postId) { return draft.links.get(topicLinkIdFor(topicId, postId)) ?? null },
        async putTopic(topic) { draft.topics.set(topic.topicId, topic) },
        async putTopicLink(link) { draft.links.set(topicLinkIdFor(link.topicId, link.postId), link) },
        async deleteTopicLink(topicId, postId) { draft.links.delete(topicLinkIdFor(topicId, postId)) },
        getPost(postId) { return draft.posts.get(postId) ?? null },
        putPost(value) { draft.posts.set(value.postId, value) },
      })
      if (start === revision) {
        data = draft
        revision += 1
        return result
      }
      transactionConflicts += 1
    }
    throw new Error('事务冲突')
  }

  function approve(value: PostRecord, topics: unknown): Promise<TopicApproval> {
    return prepareTopicSubmission({
      store,
      async reviewTopicName(actor, name) {
        reviewCalls.push(name)
        return await options.reviewTopicName?.(actor, name) ?? 'pass'
      },
    }, author, value, parseTopicSelections(topics))
  }

  function publish(value: PublishedTopicPost, approval: TopicApproval) {
    return transact(async (tx) => {
      const topics = await attachPublicTopics(tx, value, approval)
      tx.putPost({ ...value, topics })
      return topics
    })
  }

  function remove(postId: string, state: 'deleted' | 'takenDown') {
    return transact(async (tx) => {
      const previous = tx.getPost(postId)
      if (!previous) {
        throw new Error('缺少夹具帖子')
      }
      await removePublicTopics(tx, previous)
      tx.putPost({ ...previous, state })
    })
  }

  return {
    service: createCommunityTopicService({ store: options.wrapStore?.(store) ?? store, now: () => time, cursorSigningKey: signingKey }),
    advance(ms: number) { time += ms },
    snapshot: () => data,
    conflicts: () => transactionConflicts,
    reviewCalls,
    probes,
    store,
    approve,
    publish,
    remove,
    transact,
  }
}
