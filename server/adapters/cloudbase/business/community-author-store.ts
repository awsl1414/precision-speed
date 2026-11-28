import type { AuthorPostRecord, AuthorPostScan, AuthorSortTuple, CommunityAuthorDependencies, CommunityAuthorStore } from '../../../modules/community-author/index.ts'
import type { CommunityCategory } from '../../../modules/community/contracts.ts'
import type { CommunityCloudbaseDatabase } from './community-store.ts'
import { createCommunityAuthorService } from '../../../modules/community-author/index.ts'
import { readTopicApproval } from './community-review-records.ts'

type AuthorDatabase = Pick<CommunityCloudbaseDatabase, 'collection' | 'command'>

function invalidRecord(): never {
  throw new Error('作者帖子查询返回了无效记录')
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalidRecord()
  }
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalidRecord()
}

function integer(value: unknown, minimum = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : invalidRecord()
}

function optionalList(value: unknown): readonly unknown[] | undefined {
  return value === undefined || Array.isArray(value) ? value : invalidRecord()
}

function readPost(value: unknown, ownerId: string, postId: string): AuthorPostRecord | null {
  if (value === null) {
    return null
  }
  const data = record(value)
  const { state } = data
  if (data.ownerId !== ownerId || state === 'deleted') {
    return null
  }
  if (data._id !== postId) {
    invalidRecord()
  }
  const header = {
    postId,
    ownerId,
    title: text(data.title),
    submittedAtMs: integer(data.submittedAtMs),
    revision: integer(data.revision, 1),
  }
  if (state === 'takenDown') {
    return { ...header, state }
  }

  const category: CommunityCategory = data.category === 'networkExperience' || data.category === 'broadbandPlan' ? data.category : invalidRecord()
  const content = {
    ...header,
    category,
    body: text(data.body),
    imageIds: optionalList(data.imageIds),
    topics: optionalList(data.topics),
    attachment: data.attachment,
  }
  if (state === 'published') {
    return { ...content, state, publishedAtMs: integer(data.publishedAtMs) }
  }
  if (state === 'pending') {
    return { ...content, state }
  }
  if (state === 'rejected' || state === 'reviewUnavailable') {
    const reviewIssues = data.reviewFailure === undefined ? undefined : optionalList(record(data.reviewFailure).issues)
    const approval = data.reviewTopicApproval === undefined ? undefined : readTopicApproval(data.reviewTopicApproval)
    return {
      ...content,
      state,
      reviewIssues,
      topics: state === 'rejected' && approval
        ? approval.topics.map(({ name, topicId, reviewedNewName }) => reviewedNewName ? { name } : { topicId, name })
        : content.topics,
      ...(typeof data.draftId === 'string' ? { draftId: data.draftId } : {}),
    }
  }
  return invalidRecord()
}

async function scan(database: AuthorDatabase, { ownerId, asOfMs, after, limit }: AuthorPostScan) {
  const command = database.command
  const base = { ownerId, submittedAtMs: command.lte(asOfMs) }
  const tuples: AuthorSortTuple[] = []
  let last = after
  while (tuples.length <= limit) {
    const batchSize = Math.min(100, limit + 1 - tuples.length)
    const where = last === null
      ? base
      : command.and([base, command.or([
          { submittedAtMs: command.lt(last[0]) },
          { submittedAtMs: last[0], _id: command.lt(last[1]) },
        ])])
    const { data } = await database
      .collection('posts')
      .where(where)
      .orderBy('submittedAtMs', 'desc')
      .orderBy('_id', 'desc')
      .field({ _id: true, submittedAtMs: true })
      .limit(batchSize)
      .get()
    if (!Array.isArray(data) || data.length > batchSize) {
      invalidRecord()
    }
    for (const row of data) {
      const { submittedAtMs, _id } = record(row)
      const time = integer(submittedAtMs)
      const id = text(_id)
      if (time > asOfMs || (last && (time > last[0] || (time === last[0] && id >= last[1])))) {
        invalidRecord()
      }
      last = [time, id]
      tuples.push(last)
    }
    if (data.length < batchSize) {
      break
    }
  }
  return { tuples: tuples.slice(0, limit), hasMore: tuples.length > limit }
}

export function createCloudbaseCommunityAuthorStore(getDatabase: () => AuthorDatabase): CommunityAuthorStore {
  return {
    async getOwnedPost(ownerId, postId) {
      const { data } = await getDatabase().collection('posts').doc(postId).get()
      return readPost(data, ownerId, postId)
    },
    scanOwnedPosts: query => scan(getDatabase(), query),
  }
}

export function createCloudbaseCommunityAuthorService({
  getDatabase,
  ...dependencies
}: Omit<CommunityAuthorDependencies, 'store'> & { getDatabase: () => AuthorDatabase }) {
  return createCommunityAuthorService({ ...dependencies, store: createCloudbaseCommunityAuthorStore(getDatabase) })
}
