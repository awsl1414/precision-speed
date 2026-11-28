import type { AuthorDraftPost, AuthorPostDetail, AuthorPostSummary, AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { TopicReference, TopicSubmission } from '../../../shared/cloud/topics.ts'
import type { AuthorPostRecord, VerifiedPublicContent } from './ports.ts'
import { publicTopicReferences } from '../community-topics/index.ts'

const networkTypes = ['wifi', '2g', '3g', '4g', '5g', 'unknown'] as const
const issueReasons = new Set(['rejected', 'unavailable', 'invalid', 'unsupported', 'length', 'characters', 'required'])

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isImageId(value: unknown): value is string {
  return isString(value) && value.length <= 128 && !/[^\w-]/.test(value)
}

function isTopicId(value: unknown): value is string {
  return isString(value) && value.length === 64 && !/[^a-f0-9]/.test(value)
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function currentImageIds(post: Pick<Extract<AuthorPostRecord, { body: string }>, 'imageIds'>) {
  return (post.imageIds ?? []).filter(isImageId)
}

function privateTopics(topics: readonly unknown[]): (TopicReference | TopicSubmission)[] {
  return topics.flatMap((item): (TopicReference | TopicSubmission)[] => {
    const { topicId, name } = record(item)
    if (isTopicId(topicId)) {
      return [isString(name) ? { topicId, name } : { topicId }]
    }
    return isString(name) ? [{ name }] : []
  })
}

function finiteRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

export function scoreAttachment(value: unknown): AuthorScoreAttachment | undefined {
  const { nodeLabel, source, downloadBps, uploadBps, latencyMs, networkType } = record(value)
  const network = networkTypes.find(type => type === networkType)
  if (source === 'userShared' && isString(nodeLabel) && network
    && finiteRange(downloadBps, Number.MIN_VALUE, Number.MAX_VALUE) && finiteRange(uploadBps, Number.MIN_VALUE, Number.MAX_VALUE)
    && finiteRange(latencyMs, 0, 30_000)) {
    return { nodeLabel, source, downloadBps, uploadBps, latencyMs, networkType: network }
  }
}

function reviewIssues(post: Extract<AuthorPostRecord, { state: 'rejected' | 'reviewUnavailable' }>): CloudIssueV1[] {
  return (post.reviewIssues ?? []).flatMap((value): CloudIssueV1[] => {
    const { field, index, reason } = record(value)
    const exposedReason = typeof reason === 'string' && issueReasons.has(reason)
      ? reason
      : post.state === 'rejected' ? 'rejected' : 'unavailable'
    if (field === 'title' || field === 'body') {
      return [{ field, reason: exposedReason }]
    }
    if (field === 'imageIds' || field === 'topics') {
      const items = post[field] ?? []
      if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < items.length) {
        return [{ field, index, reason: exposedReason }]
      }
    }
    return []
  })
}

function renderImageIds(post: Exclude<AuthorPostRecord, { state: 'takenDown' }>, verified: VerifiedPublicContent) {
  const imageIds = currentImageIds(post)
  return post.state === 'published' ? imageIds.filter(id => verified.imageIds?.includes(id)) : imageIds
}

function imageSummary(imageIds: readonly string[]) {
  return { imageCount: imageIds.length, ...(imageIds.length ? { coverImageId: imageIds[0] } : {}) }
}

function identity({ postId, revision, submittedAtMs, title }: AuthorPostRecord) {
  return { postId, revision, submittedAtMs, title }
}

export function publicContentCandidates(post: Extract<AuthorPostRecord, { state: 'published' }>, detail: boolean) {
  return {
    postId: post.postId,
    ownerId: post.ownerId,
    revision: post.revision,
    imageIds: currentImageIds(post),
    topicIds: detail ? publicTopicReferences(post).map(topic => topic.topicId) : [],
    hasAttachment: detail && scoreAttachment(post.attachment) !== undefined,
  }
}

export function summarizePost(post: AuthorPostRecord, verified: VerifiedPublicContent): AuthorPostSummary {
  const header = identity(post)
  if (post.state === 'takenDown') {
    return { ...header, state: post.state }
  }
  return { ...header, state: post.state, ...imageSummary(renderImageIds(post, verified)) }
}

export function detailPost(post: AuthorPostRecord, verified: VerifiedPublicContent): AuthorPostDetail {
  const header = identity(post)
  if (post.state === 'takenDown') {
    return { ...header, state: post.state }
  }

  const imageIds = renderImageIds(post, verified)
  const attachment = post.state === 'published' && verified.attachment !== true ? undefined : scoreAttachment(post.attachment)
  const content = {
    ...header,
    ...imageSummary(imageIds),
    category: post.category,
    body: post.body,
    imageIds,
    ...(attachment ? { attachment } : {}),
  }
  if (post.state === 'published') {
    const { topicIds } = verified
    const topics = topicIds ? publicTopicReferences(post).filter(topic => topicIds.includes(topic.topicId)) : []
    return { ...content, state: post.state, publishedAtMs: post.publishedAtMs, topics }
  }
  const topics = privateTopics(post.topics ?? [])
  return post.state === 'pending'
    ? { ...content, state: post.state, topics }
    : { ...content, state: post.state, topics, issues: reviewIssues(post) }
}

export function draftPost(post: AuthorPostRecord): AuthorDraftPost {
  const { postId, revision, submittedAtMs } = post
  const base = { postId, revision, submittedAtMs }
  return post.state === 'published'
    ? { ...base, state: post.state, publishedAtMs: post.publishedAtMs }
    : { ...base, state: post.state }
}
