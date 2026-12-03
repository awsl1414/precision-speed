import type { ContractIssue } from '../../platform/hub/contract.ts'
import type { CursorPage } from '../../platform/hub/dto.ts'
import type { CommunityCategory } from '../community/contracts.ts'
import type { ScoreReportAttachment } from '../community/score-report.ts'
import { hasCommunityImageCover, isCommunityImageId, isCommunityImageIds } from '../community-media/image-projection.ts'
import { hasFields, isInteger, isPostScoreAttachment, isText, isTimestamp } from '../community/index.ts'

// 作者行权页消费的 DTO，字段与 Hub 契约 5.2 的 `AuthorSummary`/`AuthorDetail`/`Submission` 一致。
// `hub-read.ts` 负责把线上响应投影成这些形状；页面与草稿逻辑只依赖这里。

interface AuthorPostVersion {
  postId: string
  revision: number
  submittedAtMs: number
}

interface AuthorPostIdentity extends AuthorPostVersion {
  title: string
}

export interface TakenDownAuthorPost extends AuthorPostIdentity {
  state: 'takenDown'
}

type PrivateState = 'pending' | 'rejected' | 'reviewUnavailable'
type VisibleState = 'published' | PrivateState

interface AuthorImageSummary {
  imageCount: number
  coverImageId?: string
}

export type AuthorPostSummary = TakenDownAuthorPost | (AuthorPostIdentity & AuthorImageSummary & { state: VisibleState })

/** 作者详情里的话题项：公开版必带名称；待审版可能只有 ID（当次提交的新名称尚未定案）。 */
export type AuthorTopic = { readonly topicId: string, readonly name?: string } | { readonly name: string }

export interface AuthorTopicReference {
  readonly topicId: string
  readonly name: string
}

interface AuthorPostContent extends AuthorPostIdentity, AuthorImageSummary {
  category: CommunityCategory
  body: string
  imageIds: readonly string[]
  attachment?: ScoreReportAttachment
}

export type AuthorPostDetail = TakenDownAuthorPost | (AuthorPostContent & (
  { state: 'published', publishedAtMs: number, topics: readonly AuthorTopicReference[] }
  | ({ topics: readonly AuthorTopic[] } & (
    { state: 'pending' }
    | {
      state: 'rejected' | 'reviewUnavailable'
      issues: readonly ContractIssue[]
      revisionDraft?: { draftId: string }
    }
  ))
))

export type AuthorDraftPost = AuthorPostVersion & (
  { state: 'published', publishedAtMs: number }
  | { state: PrivateState | 'takenDown' }
)


const versionFields = ['postId', 'revision', 'state', 'submittedAtMs']
const summaryFields = [...versionFields, 'title', 'imageCount']
const contentFields = [...summaryFields, 'category', 'body', 'imageIds', 'topics']
const knownStates = ['published', 'pending', 'rejected', 'reviewUnavailable', 'takenDown']

export const authorStateLabels: Record<AuthorDraftPost['state'], string> = {
  published: '已发布',
  pending: '审核中',
  rejected: '未通过',
  reviewUnavailable: '审核暂不可用',
  takenDown: '已下架',
}

export function isReviewFailure<Post extends { state: string }>(post: Post | undefined): post is Post & { state: 'rejected' | 'reviewUnavailable' } {
  return post?.state === 'rejected' || post?.state === 'reviewUnavailable'
}

export function canDeleteUnpublished(post: { state: string } | undefined): boolean {
  return post?.state === 'pending' || post?.state === 'rejected' || post?.state === 'reviewUnavailable'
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

function hasImageSummary(value: Record<string, unknown>): boolean {
  return hasCommunityImageCover(value.imageCount, value.coverImageId)
}

function isSummary(value: unknown): value is AuthorPostSummary {
  if (hasFields(value, [...versionFields, 'title']) && value.state === 'takenDown') {
    return hasVersion(value) && isText(value.title)
  }
  return hasFields(value, summaryFields, ['coverImageId']) && value.state !== 'takenDown'
    && hasVersion(value) && isText(value.title) && hasImageSummary(value)
}

export function isAuthorPage(value: unknown, limit: number): value is CursorPage<AuthorPostSummary> {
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

function isIssue(value: unknown, imageCount: number, topicCount: number): value is ContractIssue {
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
  if (!hasFields(value, contentFields, ['coverImageId', 'attachment', 'publishedAtMs', 'issues', 'revisionDraft'])
    || !hasVersion(value) || value.state === 'takenDown' || !hasImageSummary(value)
    || !isText(value.title) || !isText(value.body)
    || (value.category !== 'networkExperience' && value.category !== 'broadbandPlan')
    || ('attachment' in value && !isPostScoreAttachment(value.attachment))) {
    return false
  }
  const { imageIds, topics, state, issues, revisionDraft } = value
  if (!isCommunityImageIds(imageIds) || imageIds.length !== value.imageCount || imageIds[0] !== value.coverImageId
    || !Array.isArray(topics) || !Array.from(topics).every(topic => isTopic(topic, state === 'published'))) {
    return false
  }
  if ('revisionDraft' in value && ((state !== 'rejected' && state !== 'reviewUnavailable')
    || !hasFields(revisionDraft, ['draftId']) || !isCommunityImageId(revisionDraft.draftId))) {
    return false
  }
  if (state === 'published') {
    return !('issues' in value) && hasPublicationTime(value)
  }
  return !('publishedAtMs' in value) && (state === 'pending'
    ? !('issues' in value)
    : Array.isArray(issues) && Array.from(issues).every(issue => isIssue(issue, imageIds.length, topics.length)))
}
