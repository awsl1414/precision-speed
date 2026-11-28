import type { AuthorPostDetail, AuthorPostSummary, CommunityAuthorDataByOperation } from '../../../shared/cloud/community-author.ts'
import type { CommunityActor } from '../community/contracts.ts'
import type { AuthorPostRecord, CommunityAuthorDependencies, VerifiedPublicContent } from './ports.ts'
import { isMediaId } from '../community-media/index.ts'
import { CommunityError } from '../community/contracts.ts'
import { communityDraftPostId } from '../community/index.ts'
import { badField, fields, identifier } from '../community/input.ts'
import { createAuthorCursor } from './cursor.ts'
import { currentImageIds, detailPost, draftPost, publicContentCandidates, summarizePost } from './projection.ts'

export type { AuthorPostRecord, AuthorPostScan, AuthorSortTuple, CommunityAuthorDependencies, CommunityAuthorStore, VerifiedPublicContent } from './ports.ts'
export { scoreAttachment } from './projection.ts'

type Author = Pick<CommunityActor, 'userId'>

function requireOwner(actor?: Author): string {
  if (!actor?.userId) {
    throw new CommunityError('AUTH_REQUIRED')
  }
  return actor.userId
}

async function storage<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch {
    throw new CommunityError('UNAVAILABLE')
  }
}

export function createCommunityAuthorService(dependencies: CommunityAuthorDependencies) {
  const { store, now, verifyPublishedContent, readBoundDraftId } = dependencies
  const cursor = createAuthorCursor(dependencies)

  async function getPost(ownerId: string, postId: string) {
    const post = await storage(() => store.getOwnedPost(ownerId, postId))
    return post?.ownerId === ownerId && post.postId === postId ? post : null
  }

  async function checkPublicContent(post: AuthorPostRecord, detail: boolean): Promise<{
    post: AuthorPostRecord | null
    verified: VerifiedPublicContent
  }> {
    if (post.state !== 'published' || !verifyPublishedContent) {
      return { post, verified: {} }
    }
    const candidate = publicContentCandidates(post, detail)
    if (candidate.imageIds.length === 0 && candidate.topicIds.length === 0 && !candidate.hasAttachment) {
      return { post, verified: {} }
    }
    const verified = await storage(() => verifyPublishedContent(candidate))
    const latest = await getPost(post.ownerId, post.postId)
    if (!latest || latest.state === 'takenDown') {
      return { post: latest, verified: {} }
    }
    if (latest.state !== 'published' || latest.revision !== post.revision) {
      throw new CommunityError('UNAVAILABLE')
    }
    return { post: latest, verified }
  }

  async function mine(input: unknown, actor?: Author): Promise<CommunityAuthorDataByOperation['community.mine']> {
    const ownerId = requireOwner(actor)
    const { limit = 20, cursor: token } = fields(input, ['cursor', 'limit'])
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      badField('limit')
    }
    const nowMs = now()
    const previous = token === undefined ? null : cursor.decode(token, ownerId, nowMs)
    const asOfMs = previous?.firstPageAsOfMs ?? nowMs
    const { tuples, hasMore } = await storage(() => store.scanOwnedPosts({
      ownerId,
      asOfMs,
      after: previous?.lastScannedSortTuple ?? null,
      limit: 5 * limit,
    }))

    const items: AuthorPostSummary[] = []
    let scanned = 0
    while (scanned < tuples.length && items.length < limit) {
      const batch = tuples.slice(scanned, scanned + (limit - items.length))
      const results = await Promise.all(batch.map(async ([submittedAtMs, postId]) => {
        const candidate = await getPost(ownerId, postId)
        if (candidate?.submittedAtMs !== submittedAtMs) {
          return null
        }
        const { post, verified } = await checkPublicContent(candidate, false)
        return post?.submittedAtMs === submittedAtMs ? summarizePost(post, verified) : null
      }))
      scanned += batch.length
      for (const result of results) {
        if (result) {
          items.push(result)
        }
      }
    }
    const nextCursor = scanned > 0 && (hasMore || scanned < tuples.length)
      ? cursor.encode(ownerId, asOfMs, tuples[scanned - 1])
      : null
    return { items, nextCursor, asOfMs }
  }

  async function myPost(input: unknown, actor?: Author): Promise<AuthorPostDetail> {
    const ownerId = requireOwner(actor)
    const postId = identifier(fields(input, ['postId']).postId, 'postId')
    const candidate = await getPost(ownerId, postId)
    if (!candidate) {
      throw new CommunityError('NOT_FOUND')
    }
    const { post, verified } = await checkPublicContent(candidate, true)
    if (!post) {
      throw new CommunityError('NOT_FOUND')
    }
    if (post.state !== 'rejected' && post.state !== 'reviewUnavailable') {
      return detailPost(post, verified)
    }
    const imageIds = currentImageIds(post)
    let draftId = post.draftId
    if (!draftId && readBoundDraftId && imageIds.length) {
      draftId = await storage(() => readBoundDraftId({ ownerId, postId, revision: post.revision, imageIds }))
      const latest = await getPost(ownerId, postId)
      if (!latest) {
        throw new CommunityError('NOT_FOUND')
      }
      if (latest.state === 'takenDown') {
        return detailPost(latest, {})
      }
      if (latest.revision !== post.revision || latest.state !== post.state) {
        throw new CommunityError('UNAVAILABLE')
      }
    }
    const detail = detailPost(post, verified)
    if (draftId && isMediaId(draftId) && communityDraftPostId(ownerId, draftId) === postId
      && (detail.state === 'rejected' || detail.state === 'reviewUnavailable')) {
      return { ...detail, revisionDraft: { draftId } }
    }
    return detail
  }

  async function draftStatus(input: unknown, actor?: Author): Promise<CommunityAuthorDataByOperation['community.draftStatus']> {
    const ownerId = requireOwner(actor)
    const draftId = identifier(fields(input, ['draftId']).draftId, 'draftId')
    const post = await getPost(ownerId, communityDraftPostId(ownerId, draftId))
    return { post: post ? draftPost(post) : null }
  }

  return { mine, myPost, draftStatus }
}
