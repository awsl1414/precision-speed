import type { PublicTopic, TopicDataByOperation, TopicPostSummary } from '../../../shared/cloud/topics.ts'
import type { CommunityActor, PostRecord, PublicationSortTuple } from '../community/contracts.ts'
import type { PublishedTopicPost, TopicLink, TopicLinkPage, TopicNameProbe, TopicReadDependencies, TopicReadStore, TopicRecord } from './ports.ts'
import { isUnicodeWhitespace, validateTopicName } from '../../../shared/community/topic-name.ts'
import { CommunityError } from '../community/contracts.ts'
import { badField, excerpt, fields } from '../community/input.ts'
import { createTopicCursor } from './cursor.ts'
import { isTopicId, publicTopic, publicTopicReferences, topicIdFor, topicStorage } from './model.ts'

const defaultLimit = 20
const searchMaxExamined = 400
const pageScanFactor = 5

function limitField(value: unknown = defaultLimit, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    badField('limit')
  }
  return value
}

function searchKey(value: unknown = ''): string {
  if (typeof value !== 'string') {
    badField('query')
  }
  const nonWhitespace = [...value].filter(character => !isUnicodeWhitespace(character))
  if (nonWhitespace.length === 0 || (nonWhitespace.length === 1 && nonWhitespace[0] === '#')) {
    return ''
  }
  const name = validateTopicName(value)
  if (name.ok) {
    return name.normalizedName
  }
  if (name.reason === 'length' || name.reason === 'required') {
    // 搜索可输入单字或连字符。空格隔开占位字母，继续使用与发布相同的 Unicode 规范化。
    const partial = validateTopicName(`${value} a`)
    if (partial.ok && partial.normalizedName.endsWith(' a')) {
      return partial.normalizedName.slice(0, -2)
    }
  }
  return badField('query', name.reason)
}

function discoverable(topic: TopicRecord | undefined | null): topic is TopicRecord {
  return !!topic && publicTopic(topic).publicPostCount > 0
}

function visibleParent(post: PostRecord | undefined, link: TopicLink): post is PublishedTopicPost {
  return post?.state === 'published' && post.postId === link.postId && post.publishedAtMs === link.publishedAtMs
    && publicTopicReferences(post).some(({ topicId }) => topicId === link.topicId)
}

export function summarizeTopicPost(post: PublishedTopicPost, actor?: CommunityActor): TopicPostSummary {
  const topics = publicTopicReferences(post)
  const imageIds = (post.imageIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
  return {
    postId: post.postId,
    category: post.category,
    title: post.title,
    excerpt: excerpt(post.body),
    nickname: post.nickname,
    publishedAtMs: post.publishedAtMs,
    replyCount: post.replyCount,
    topics: topics.slice(0, 2),
    moreTopics: topics.length > 2 ? topics.length - 2 : false,
    imageCount: imageIds.length,
    ...(imageIds.length > 0 ? { coverImageId: imageIds[0] } : {}),
    ...(actor?.userId === post.ownerId ? { mine: true } : {}),
  }
}

function validateLinkPage({ links, hasMore }: TopicLinkPage, limit: number): void {
  if (links.length > limit || (hasMore && links.length !== limit)) {
    throw new CommunityError('UNAVAILABLE')
  }
}

async function recentTopics(store: TopicReadStore, asOfMs: number, limit: number): Promise<PublicTopic[]> {
  const items = new Map<string, PublicTopic>()
  let after: TopicLink | null = null
  let remaining = searchMaxExamined
  while (remaining > 0 && items.size < limit) {
    const batchSize = Math.min(remaining, Math.max(20, 2 * limit))
    const page = await store.scanRecentTopicLinks({ asOfMs, after, limit: batchSize })
    validateLinkPage(page, batchSize)
    const { links, hasMore } = page
    const unchecked = links.filter(link => !items.has(link.topicId) && link.publishedAtMs <= asOfMs)
    if (unchecked.length > 0) {
      const parents = await store.getPosts([...new Set(unchecked.map(link => link.postId))])
      const visibleIds = [...new Set(unchecked.filter(link => visibleParent(parents.get(link.postId), link)).map(link => link.topicId))]
      const topics = visibleIds.length > 0 ? await store.getTopics(visibleIds) : new Map<string, TopicRecord>()
      for (const id of visibleIds) {
        const topic = topics.get(id)
        if (discoverable(topic)) {
          items.set(id, publicTopic(topic))
          if (items.size === limit) {
            break
          }
        }
      }
    }
    if (!hasMore) {
      break
    }
    remaining -= links.length
    if (remaining === 0 && items.size < limit) {
      throw new CommunityError('UNAVAILABLE')
    }
    after = links[links.length - 1]
  }
  return [...items.values()]
}

async function nameMatches(store: TopicReadStore, normalizedQuery: string, match: TopicNameProbe['match'], limit: number): Promise<PublicTopic[]> {
  const probeLimit = pageScanFactor * limit
  const probe = await store.probeTopicNames({ match, normalizedQuery, limit: probeLimit, maxExamined: searchMaxExamined })
  if (probe.status === 'budgetExceeded' || probe.topicIds.length > probeLimit) {
    throw new CommunityError('UNAVAILABLE')
  }
  const topicIds = [...new Set(probe.topicIds)]
  const topics = topicIds.length > 0 ? await store.getTopics(topicIds) : new Map<string, TopicRecord>()
  const items: PublicTopic[] = []
  for (const id of topicIds) {
    const topic = topics.get(id)
    if (!discoverable(topic) || topic.normalizedName === normalizedQuery) {
      continue
    }
    const prefix = topic.normalizedName.startsWith(normalizedQuery)
    if (match === 'prefix' ? prefix : !prefix && topic.normalizedName.includes(normalizedQuery)) {
      items.push(publicTopic(topic))
      if (items.length === limit) {
        break
      }
    }
  }
  if (items.length < limit && probe.hasMore) {
    throw new CommunityError('UNAVAILABLE')
  }
  return items
}

export function createCommunityTopicService({ store, now, cursorSigningKey, getPostImages }: TopicReadDependencies) {
  const cursorCodec = createTopicCursor(cursorSigningKey)

  async function topicSearch(input: unknown): Promise<TopicDataByOperation['community.topicSearch']> {
    const { query, limit } = fields(input, ['query', 'limit'])
    const size = limitField(limit, 20)
    const normalizedQuery = searchKey(query)
    return topicStorage(async () => {
      if (!normalizedQuery) {
        return { items: await recentTopics(store, now(), size) }
      }
      const exact = await store.getTopic(topicIdFor(normalizedQuery))
      const items = discoverable(exact) && exact.normalizedName === normalizedQuery ? [publicTopic(exact)] : []
      const exactTopicId = items[0]?.topicId
      for (const match of ['prefix', 'contains'] as const) {
        if (items.length === size) {
          break
        }
        items.push(...await nameMatches(store, normalizedQuery, match, size - items.length))
      }
      return { items, ...(exactTopicId === undefined ? {} : { exactTopicId }) }
    })
  }

  async function topicPosts(input: unknown, actor?: CommunityActor): Promise<TopicDataByOperation['community.topicPosts']> {
    const { topicId, cursor, limit } = fields(input, ['topicId', 'cursor', 'limit'])
    if (!isTopicId(topicId)) {
      badField('topicId')
    }
    const size = limitField(limit, 50)
    const time = now()
    const previous = cursor === undefined ? null : cursorCodec.decode(cursor, topicId, actor, time)
    const asOfMs = previous?.firstPageAsOfMs ?? time
    return topicStorage(async () => {
      const topic = await store.getTopic(topicId)
      if (!topic) {
        throw new CommunityError('NOT_FOUND')
      }
      const header = publicTopic(topic)
      if (header.publicPostCount === 0) {
        return { topic: header, items: [], nextCursor: null, asOfMs }
      }
      const scanLimit = pageScanFactor * size
      const page = await store.scanTopicLinks({ topicId, limit: scanLimit, asOfMs, after: previous?.lastScannedSortTuple ?? null })
      validateLinkPage(page, scanLimit)
      const { links, hasMore } = page
      const items: TopicPostSummary[] = []
      let scanned = 0
      while (scanned < links.length && items.length < size) {
        const batch = links.slice(scanned, scanned + size - items.length)
        const posts = await store.getPosts([...new Set(batch.map(link => link.postId))])
        const summaries = await Promise.all(batch.map(async (link) => {
          const post = posts.get(link.postId)
          if (link.topicId !== topicId || link.publishedAtMs > asOfMs || !visibleParent(post, link)) {
            return null
          }
          const imageIds = getPostImages ? await getPostImages(post) : post.imageIds
          return imageIds === null ? null : summarizeTopicPost({ ...post, imageIds }, actor)
        }))
        scanned += batch.length
        items.push(...summaries.filter(summary => summary !== null))
      }
      const last = links[scanned - 1]
      const after: PublicationSortTuple | null = last && (hasMore || scanned < links.length) ? [last.publishedAtMs, last.postId] : null
      const currentTopic = links.length > 0 ? await store.getTopic(topicId) : topic
      if (!currentTopic) {
        throw new CommunityError('UNAVAILABLE')
      }
      const currentHeader = publicTopic(currentTopic)
      if (currentHeader.publicPostCount === 0) {
        return { topic: currentHeader, items: [], nextCursor: null, asOfMs }
      }
      return {
        topic: currentHeader,
        items,
        nextCursor: after ? cursorCodec.encode(topicId, actor, asOfMs, after) : null,
        asOfMs,
      }
    })
  }

  return { topicSearch, topicPosts }
}
