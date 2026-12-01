import type { TopicNameError } from '../../../shared/community/topic-name.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'

export const maxDraftTopics = 5

export interface HubDraftTopicSource {
  readonly appBase: string
  readonly environment: string
}

interface TopicSource {
  readonly hubTopicSource?: HubDraftTopicSource
}

export interface ExistingTopicSelection extends TopicSource {
  readonly topicId: string
  readonly name: string
}

export type DraftTopicSelection = ExistingTopicSelection | (TopicSource & { readonly name: string, readonly topicId?: never })

export interface DraftTopic extends TopicSource {
  readonly topicId?: string
  readonly displayName: string
  readonly normalizedName: string
}

export type DraftTopics = readonly DraftTopic[]
export type TopicSubmission = { topicId: string } | { name: string }

export type DraftTopicResult
  = | { status: 'selected' | 'duplicate' | 'limit', topics: DraftTopics }
    | { status: 'invalid', topics: DraftTopics, reason: TopicNameError | 'topicId' | 'scope' }

export function removeDraftTopic(topics: DraftTopics, index: number): DraftTopics {
  return topics[index] === undefined ? topics : topics.filter((_, position) => position !== index)
}

function sameTopicSource(a?: HubDraftTopicSource, b?: HubDraftTopicSource) {
  return a?.appBase === b?.appBase && a?.environment === b?.environment
}

function selectTopic(topics: DraftTopics, selection: DraftTopicSelection, asPrimary: boolean): DraftTopicResult {
  const name = validateTopicName(selection.name)
  if (!name.ok) {
    return { status: 'invalid', topics, reason: name.reason }
  }
  const { topicId } = selection
  if (topicId !== undefined && (typeof topicId !== 'string' || topicId.length === 0)) {
    return { status: 'invalid', topics, reason: 'topicId' }
  }
  const { hubTopicSource } = selection
  if (hubTopicSource && topics.some(topic => topic.hubTopicSource && !sameTopicSource(topic.hubTopicSource, hubTopicSource))) {
    return { status: 'invalid', topics, reason: 'scope' }
  }
  const topic: DraftTopic = {
    displayName: name.displayName,
    normalizedName: name.normalizedName,
    ...(topicId === undefined ? {} : { topicId }),
    ...(hubTopicSource ? { hubTopicSource } : {}),
  }
  const sameId = topicId === undefined
    ? -1
    : topics.findIndex(other => other.topicId === topicId && sameTopicSource(other.hubTopicSource, hubTopicSource))
  const sameTopic = sameId === -1 ? topics.findIndex(topic => topic.normalizedName === name.normalizedName) : sameId
  if (sameTopic !== -1) {
    if (!asPrimary) {
      return { status: 'duplicate', topics: hubTopicSource ? topics.map((other, index) => index === sameTopic ? topic : other) : topics }
    }
    const existing = topics[sameTopic]
    const primary = hubTopicSource || (existing.topicId !== topicId && !existing.hubTopicSource) ? topic : existing
    return { status: 'selected', topics: [primary, ...removeDraftTopic(topics, sameTopic)] }
  }
  if (topics.length >= maxDraftTopics) {
    return { status: 'limit', topics }
  }
  return { status: 'selected', topics: asPrimary ? [topic, ...topics] : [...topics, topic] }
}

export function addDraftTopic(topics: DraftTopics, selection: DraftTopicSelection): DraftTopicResult {
  return selectTopic(topics, selection, false)
}

export function prefillDraftTopic(topics: DraftTopics, topic: ExistingTopicSelection): DraftTopicResult {
  return selectTopic(topics, topic, true)
}

export function setPrimaryDraftTopic(topics: DraftTopics, index: number): DraftTopics {
  const topic = topics[index]
  return index === 0 || topic === undefined ? topics : [topic, ...removeDraftTopic(topics, index)]
}

export function hasHubDraftTopics(topics: DraftTopics | undefined): boolean {
  return topics?.some(topic => 'hubTopicSource' in topic) ?? false
}

export function toTopicSubmissions(topics: DraftTopics): TopicSubmission[] {
  if (hasHubDraftTopics(topics)) {
    throw new Error('Hub 话题不能转换为旧投稿请求。')
  }
  return topics.map(topic => topic.topicId === undefined ? { name: topic.displayName } : { topicId: topic.topicId })
}
