import type { AuthorDraftPost, AuthorPostDetail, AuthorPostSummary, AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudIssueV1, CloudPageV1 } from '../../../shared/cloud/index.ts'
import { hasFields, isInteger, isText, isTimestamp } from '../community/index.ts'

const versionFields = ['postId', 'revision', 'state', 'submittedAtMs']
const summaryFields = [...versionFields, 'title', 'imageCount']
const contentFields = [...summaryFields, 'category', 'body', 'imageIds', 'topics']
const knownStates = ['published', 'pending', 'rejected', 'reviewUnavailable', 'takenDown']
const networkTypes = ['wifi', '2g', '3g', '4g', '5g', 'unknown']

export const authorStateLabels: Record<AuthorDraftPost['state'], string> = {
  published: '已发布',
  pending: '审核中',
  rejected: '未通过',
  reviewUnavailable: '审核暂不可用',
  takenDown: '已下架',
}

export function isReviewFailure(post: { state: string } | undefined): boolean {
  return post?.state === 'rejected' || post?.state === 'reviewUnavailable'
}

function hasVersion(value: Record<string, unknown>): boolean {
  return isText(value.postId) && isInteger(value.revision) && value.revision > 0
    && isTimestamp(value.submittedAtMs) && typeof value.state === 'string' && knownStates.includes(value.state)
}

function hasPublicationTime(value: Record<string, unknown>): boolean {
  return isTimestamp(value.publishedAtMs) && isTimestamp(value.submittedAtMs) && value.publishedAtMs >= value.submittedAtMs
}

export function isAuthorDraftPost(value: unknown): value is AuthorDraftPost {
  if (!hasFields(value, versionFields, ['publishedAtMs']) || !hasVersion(value)) {
    return false
  }
  return value.state === 'published' ? hasPublicationTime(value) : !('publishedAtMs' in value)
}

function isImageId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
}

function hasImageSummary(value: Record<string, unknown>): boolean {
  return isInteger(value.imageCount) && value.imageCount <= 9
    && (value.imageCount === 0 ? !('coverImageId' in value) : isImageId(value.coverImageId))
}

function isSummary(value: unknown): value is AuthorPostSummary {
  if (hasFields(value, [...versionFields, 'title']) && value.state === 'takenDown') {
    return hasVersion(value) && isText(value.title)
  }
  return hasFields(value, summaryFields, ['coverImageId']) && value.state !== 'takenDown'
    && hasVersion(value) && isText(value.title) && hasImageSummary(value)
}

export function isAuthorPage(value: unknown, limit: number): value is CloudPageV1<AuthorPostSummary> {
  if (!hasFields(value, ['items', 'nextCursor', 'asOfMs']) || !isTimestamp(value.asOfMs)) {
    return false
  }
  const { items, nextCursor, asOfMs } = value
  const ids = new Set<string>()
  let latest = asOfMs
  return (nextCursor === null || isText(nextCursor)) && Array.isArray(items) && items.length <= limit
    && Array.from(items).every((item) => {
      if (!isSummary(item) || item.submittedAtMs > latest || ids.has(item.postId)) {
        return false
      }
      ids.add(item.postId)
      latest = item.submittedAtMs
      return true
    })
}

function isTopic(value: unknown, published: boolean): boolean {
  if (!published && hasFields(value, ['name'])) {
    return isText(value.name)
  }
  return hasFields(value, published ? ['topicId', 'name'] : ['topicId'], published ? [] : ['name'])
    && typeof value.topicId === 'string' && /^[a-f0-9]{64}$/.test(value.topicId)
    && (!('name' in value) || isText(value.name))
}

function positiveFinite(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isAttachment(value: unknown): value is AuthorScoreAttachment {
  return hasFields(value, ['nodeLabel', 'source', 'downloadBps', 'uploadBps', 'latencyMs', 'networkType'])
    && value.source === 'userShared' && isText(value.nodeLabel)
    && positiveFinite(value.downloadBps) && positiveFinite(value.uploadBps)
    && typeof value.latencyMs === 'number' && value.latencyMs >= 0 && value.latencyMs <= 30_000
    && typeof value.networkType === 'string' && networkTypes.includes(value.networkType)
}

function isIssue(value: unknown, imageCount: number, topicCount: number): value is CloudIssueV1 {
  return hasFields(value, ['field', 'reason'], ['index']) && isText(value.reason)
    && ((value.field === 'title' || value.field === 'body')
      ? !('index' in value)
      : isInteger(value.index) && (
        (value.field === 'topics' && value.index < topicCount)
        || (value.field === 'imageIds' && value.index < imageCount)
      ))
}

export function isAuthorDetail(value: unknown): value is AuthorPostDetail {
  if (hasFields(value, [...versionFields, 'title']) && value.state === 'takenDown') {
    return hasVersion(value) && isText(value.title)
  }
  if (!hasFields(value, contentFields, ['coverImageId', 'attachment', 'publishedAtMs', 'issues'])
    || !hasVersion(value) || value.state === 'takenDown' || !hasImageSummary(value)
    || !isText(value.title) || !isText(value.body)
    || (value.category !== 'networkExperience' && value.category !== 'broadbandPlan')
    || ('attachment' in value && !isAttachment(value.attachment))) {
    return false
  }
  const { imageIds, topics, state, issues } = value
  if (!Array.isArray(imageIds) || imageIds.length !== value.imageCount || imageIds[0] !== value.coverImageId
    || !Array.from(imageIds).every(isImageId) || new Set(imageIds).size !== imageIds.length
    || !Array.isArray(topics) || !Array.from(topics).every(topic => isTopic(topic, state === 'published'))) {
    return false
  }
  if (state === 'published') {
    return !('issues' in value) && hasPublicationTime(value)
  }
  return !('publishedAtMs' in value) && (state === 'pending'
    ? !('issues' in value)
    : Array.isArray(issues) && Array.from(issues).every(issue => isIssue(issue, imageIds.length, topics.length)))
}
