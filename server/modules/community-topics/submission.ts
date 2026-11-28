import type { CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { TopicReference } from '../../../shared/cloud/topics.ts'
import type { CommunityActor } from '../community/contracts.ts'
import type { TopicPostVersion, TopicRecord, TopicReviewDependencies, TopicTransaction } from './ports.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { CommunityError } from '../community/contracts.ts'
import { badField } from '../community/input.ts'
import { isTopicId, publicTopic, topicIdFor, topicStorage } from './model.ts'

interface TopicCandidate extends TopicReference {
  readonly normalizedName: string
}

export type ParsedTopicSelection = { readonly index: number } & (
  { readonly kind: 'reference', readonly topicId: string }
  | ({ readonly kind: 'candidate' } & TopicCandidate)
)

interface ApprovedTopic extends TopicCandidate {
  readonly reviewedNewName: boolean
}

export interface TopicApproval {
  readonly post: Readonly<TopicPostVersion>
  readonly topics: readonly ApprovedTopic[]
}

function issue(index: number, reason: string): CloudIssueV1 {
  return { field: 'topics', index, reason }
}

export function parseTopicSelections(input: unknown): ParsedTopicSelection[] {
  if (!Array.isArray(input)) {
    badField('topics')
  }
  if (input.length > 5) {
    badField('topics', 'length')
  }
  const topics = new Map<string, ParsedTopicSelection>()
  const issues: CloudIssueV1[] = []
  for (const [index, item] of input.entries()) {
    const keys = typeof item === 'object' && item !== null ? Reflect.ownKeys(item) : []
    if (keys.length === 1 && keys[0] === 'topicId' && isTopicId(item.topicId)) {
      const { topicId } = item
      if (!topics.has(topicId)) {
        topics.set(topicId, { index, kind: 'reference', topicId })
      }
      continue
    }
    if (keys.length !== 1 || keys[0] !== 'name') {
      issues.push(issue(index, 'invalid'))
      continue
    }
    const validated = validateTopicName(item.name)
    if (!validated.ok) {
      issues.push(issue(index, validated.reason))
      continue
    }
    const { displayName: name, normalizedName } = validated
    const topicId = topicIdFor(normalizedName)
    if (!topics.has(topicId)) {
      topics.set(topicId, { index, kind: 'candidate', topicId, name, normalizedName })
    }
  }
  if (issues.length > 0) {
    throw new CommunityError('BAD_REQUEST', issues)
  }
  return [...topics.values()]
}

function verifyIdentity(topic: TopicRecord, topicId: string, normalizedName = topic.normalizedName): void {
  if (topic.topicId !== topicId || topic.normalizedName !== normalizedName || topicIdFor(normalizedName) !== topicId) {
    throw new CommunityError('UNAVAILABLE')
  }
  publicTopic(topic)
}

export async function prepareTopicSubmission(
  { store, reviewTopicName }: TopicReviewDependencies,
  actor: CommunityActor,
  { postId, ownerId, revision }: TopicPostVersion,
  selections: readonly ParsedTopicSelection[],
): Promise<TopicApproval> {
  if (actor.userId !== ownerId) {
    throw new CommunityError('CONFLICT')
  }
  const candidates = await topicStorage(() => Promise.all(selections.map(async (selection) => {
    const stored = await store.getTopic(selection.topicId)
    if (stored) {
      verifyIdentity(stored, selection.topicId, selection.kind === 'candidate' ? selection.normalizedName : undefined)
      const { topicId, name, normalizedName } = stored
      return { index: selection.index, topic: { topicId, name, normalizedName, reviewedNewName: false } }
    }
    if (selection.kind === 'reference') {
      return { index: selection.index, topic: null }
    }
    const { topicId, name, normalizedName } = selection
    return { index: selection.index, topic: { topicId, name, normalizedName, reviewedNewName: true } }
  })))
  const missing = candidates.filter(({ topic }) => topic === null)
  if (missing.length > 0) {
    throw new CommunityError('BAD_REQUEST', missing.map(({ index }) => issue(index, 'invalid')))
  }
  const topics = candidates.flatMap(({ topic, index }) => topic ? [{ topic, index }] : [])
  const checked = await Promise.all(topics.filter(({ topic }) => topic.reviewedNewName).map(async ({ topic, index }) => {
    try {
      return { index, outcome: await reviewTopicName(actor, topic.name) }
    }
    catch {
      return { index, outcome: 'unavailable' }
    }
  }))
  const rejected = checked.filter(({ outcome }) => outcome === 'rejected')
  if (rejected.length > 0) {
    throw new CommunityError('CONTENT_REJECTED', rejected.map(({ index }) => issue(index, 'rejected')))
  }
  const unavailable = checked.filter(({ outcome }) => outcome !== 'pass')
  if (unavailable.length > 0) {
    throw new CommunityError('REVIEW_UNAVAILABLE', unavailable.map(({ index }) => issue(index, 'unavailable')))
  }
  return { post: { postId, ownerId, revision }, topics: topics.map(({ topic }) => topic) }
}

export async function resolveTopicApproval(tx: TopicTransaction, post: TopicPostVersion, approval: TopicApproval) {
  const expected = approval.post
  if (post.postId !== expected.postId || post.ownerId !== expected.ownerId || post.revision !== expected.revision) {
    throw new CommunityError('CONFLICT')
  }
  return Promise.all(approval.topics.map(async ({ topicId, name, normalizedName, reviewedNewName }) => {
    const stored = await tx.getTopic(topicId)
    if (stored) {
      verifyIdentity(stored, topicId, normalizedName)
      if (!reviewedNewName && stored.name !== name) {
        throw new CommunityError('CONFLICT')
      }
      return stored
    }
    // 跳过文本审核依赖已有话题。事务重读时若该记录已不存在，阻止未经审核的名称首次公开。
    if (!reviewedNewName) {
      throw new CommunityError('CONFLICT')
    }
    return { topicId, name, normalizedName, publicPostCount: 0, discoverable: false }
  }))
}

export async function confirmTopicSubmission(tx: TopicTransaction, post: TopicPostVersion, approval: TopicApproval): Promise<void> {
  await resolveTopicApproval(tx, post, approval)
}
