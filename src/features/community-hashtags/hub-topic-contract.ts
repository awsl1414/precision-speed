import type { PostSummary, WirePage } from '../community/hub-r7-contract.ts'
import { isUnicodeWhitespace, validateTopicName } from '../../../shared/community/topic-name.ts'
import { arrayOf, integer, nullable, pathSegment, positive, record, shape } from '../community/hub-r7-contract.ts'

export interface TopicReference {
  readonly topicId: string
  readonly name: string
}

export interface TopicCount extends TopicReference {
  readonly publicPostCount: number
}

export interface HubTopicSearchResult {
  readonly items: readonly TopicCount[]
  readonly asOfMs: number
  readonly exactTopicId?: string
}

export interface HubTopicPost extends PostSummary {
  readonly topics: readonly TopicReference[]
  readonly remainingTopicCount: number
}

export interface WireTopicPage extends WirePage<HubTopicPost> {
  readonly topic: TopicCount
}

type Guard<T> = (value: unknown) => value is T
const safeSegment: Guard<string> = (value): value is string => !!pathSegment(value)
const canonicalName: Guard<string> = (value): value is string => {
  const name = validateTopicName(value)
  return name.ok && name.displayName === value
}
const topicFields = { topicId: safeSegment, name: canonicalName }
const topicReference = shape<TopicReference>(topicFields)
const topicCount = shape<TopicCount>({ ...topicFields, publicPostCount: integer })
const discoverable = (value: unknown): value is TopicCount => topicCount(value) && positive(value.publicPostCount)
const searchShape = shape<HubTopicSearchResult>({ items: arrayOf(discoverable), asOfMs: integer }, { exactTopicId: safeSegment })

export function validSearchQuery(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const nonWhitespace = [...value].filter(character => !isUnicodeWhitespace(character))
  if (!nonWhitespace.length || (nonWhitespace.length === 1 && nonWhitespace[0] === '#')) {
    return true
  }
  const name = validateTopicName(value)
  if (name.ok) {
    return true
  }
  if (name.reason === 'characters') {
    return false
  }
  // 搜索允许单字与连字符；补齐最短名称以复用 Unicode 规则，但不改上行查询。
  return validateTopicName(`${value} a`).ok
}

export function searchResult(limit: number): Guard<HubTopicSearchResult> {
  return (value): value is HubTopicSearchResult => searchShape(value)
    && value.items.length <= limit
    && (value.exactTopicId === undefined || value.items.some(item => item.topicId === value.exactTopicId))
}

export function topicPage(coreGuard: Guard<PostSummary>, member: boolean): Guard<WireTopicPage> {
  const post = (value: unknown): value is HubTopicPost => {
    if (!record(value)) {
      return false
    }
    const { topics, remainingTopicCount, ...core } = value
    return Array.isArray(topics) && topics.length <= 2 && arrayOf(topicReference)(topics)
      && new Set(topics.map(topic => topic.topicId)).size === topics.length
      && integer(remainingTopicCount) && remainingTopicCount <= 3
      && (remainingTopicCount === 0 || topics.length === 2)
      && coreGuard(core) && (member || core.mine === undefined)
  }
  return shape<WireTopicPage>({ items: arrayOf(post), nextCursor: nullable(safeSegment), asOfMs: integer, topic: topicCount })
}
