import type { MediaImage } from '../community-media/index.ts'
import type { ImageReviewSubmissionTransaction, ImageReviewTarget, ImageReviewWork, StageImageReview } from './ports.ts'
import { createHash } from 'node:crypto'
import { isMediaId, isMediaImageIdList } from '../community-media/index.ts'
import { CommunityError } from '../community/contracts.ts'
import { imageReviewWorkKind } from './ports.ts'

export const reviewDeadlineMs = 35 * 60_000
export const reviewRetentionMs = 48 * 60 * 60_000
export const initialReviewAttempt = 1

function key(parts: readonly (string | number)[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function entityKey(postId: string, imageId: string) {
  return key(['precision.community.image-review.entity.v1', postId, imageId])
}

export function imageReviewWorkId({ postId, revision, imageId }: ImageReviewTarget, attempt = initialReviewAttempt): string {
  return key(['work_item', imageReviewWorkKind, entityKey(postId, imageId), revision, attempt])
}

export function imageReviewTraceKey(appId: string, traceId: string): string {
  return key(['precision.moderation.inbox.v1', appId, traceId])
}

export function isDigest(value: string | undefined): value is string {
  return typeof value === 'string' && value.length === 64 && !/[^a-f\d]/.test(value)
}

export function belongsToReview(image: MediaImage | null, target: ImageReviewTarget, ownerId: string): image is Extract<MediaImage, { state: 'bound' }> {
  return image?.state === 'bound' && image.imageId === target.imageId && image.ownerId === ownerId
    && image.binding.postId === target.postId && image.binding.revision === target.revision
}

export function workIdentity(work: ImageReviewWork) {
  const { id, kind, entityId, postId, revision, imageId, attempt, deadlineAtMs } = work
  return { id, kind, entityId, postId, revision, imageId, attempt, deadlineAtMs }
}

export function cancelledWork(work: ImageReviewWork, nowMs: number): ImageReviewWork {
  return { ...workIdentity(work), state: 'cancelled', purgeAtMs: nowMs + reviewRetentionMs }
}

export async function cancelPostImageReview(
  tx: ImageReviewSubmissionTransaction,
  post: { readonly postId: string, readonly revision: number, readonly imageIds: readonly string[] },
  nowMs: number,
): Promise<void> {
  for (const imageId of post.imageIds) {
    const work = await tx.getWork(imageReviewWorkId({ postId: post.postId, revision: post.revision, imageId }))
    if (work && work.state !== 'done' && work.state !== 'cancelled') {
      await tx.putWork(cancelledWork(work, nowMs))
    }
  }
}

export async function stagePostImageReview(tx: ImageReviewSubmissionTransaction, input: StageImageReview): Promise<void> {
  const { mode, postId, expectedRevision, imageIds, ownerId, openId, submittedAtMs, submissionDigest } = input
  const revision = expectedRevision + 1
  const deadlineAtMs = submittedAtMs + reviewDeadlineMs
  if (!isMediaId(postId) || !isMediaImageIdList(imageIds, 1) || !isDigest(submissionDigest)
    || !ownerId || typeof openId !== 'string' || !openId.trim()
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(revision)
    || !Number.isSafeInteger(submittedAtMs) || submittedAtMs < 0 || !Number.isSafeInteger(deadlineAtMs)) {
    throw new CommunityError('BAD_REQUEST')
  }

  const previous = await tx.getPost(postId)
  if (previous && previous.ownerId !== ownerId) {
    throw new CommunityError('NOT_FOUND')
  }
  const allowed = previous
    ? (previous.state === 'rejected' && mode === 'revise')
    || (previous.state === 'reviewUnavailable' && mode === 'retryUnchanged'
      && previous.reviewSubmissionDigest === submissionDigest
      && previous.imageIds.length === imageIds.length && previous.imageIds.every((id, index) => id === imageIds[index]))
    : mode === 'submit'
  if (!allowed || (previous?.revision ?? 0) !== expectedRevision) {
    throw new CommunityError('CONFLICT')
  }

  if (previous) {
    await cancelPostImageReview(tx, previous, submittedAtMs)
  }
  for (const [index, imageId] of imageIds.entries()) {
    const target = { postId, revision, imageId }
    const image = await tx.getImage(imageId)
    if (!belongsToReview(image, target, ownerId) || (!image.sealed && !image.variants)) {
      throw new CommunityError('BAD_REQUEST', [{ field: 'imageIds', index, reason: 'invalid' }])
    }
    await tx.insertWork({
      ...target,
      id: imageReviewWorkId(target),
      kind: imageReviewWorkKind,
      entityId: entityKey(postId, imageId),
      attempt: initialReviewAttempt,
      state: 'pending',
      openId,
      leaseVersion: 0,
      deadlineAtMs,
      nextRunAtMs: submittedAtMs,
    })
  }
}
