import type { MediaTransaction } from '../../../modules/community-media/index.ts'
import type { PostRecord } from '../../../modules/community/index.ts'
import type { RankingScope, ScoreCatalog, ValidatedScoreReport } from '../../../modules/ranking/index.ts'
import type { RankingCloudbaseCollections, RankingRateLimit } from './ranking-store.ts'
import { scoreAttachment } from '../../../modules/community-author/index.ts'
import { isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { CommunityError } from '../../../modules/community/index.ts'
import { prepareScoreClaim, validateScoreReport } from '../../../modules/ranking/index.ts'
import { cloudbaseScoreClaimTransaction, reserveRankingQuota } from './ranking-store.ts'

export function validateCommunityScore(report: unknown, catalog: ScoreCatalog, acceptedAtMs: number) {
  const verified = validateScoreReport(report, catalog, acceptedAtMs)
  if (!verified.ok) {
    throw new CommunityError('INVALID_SCORE', verified.issue ? [verified.issue] : undefined)
  }
  return verified.data
}

export async function confirmCommunityScore(
  raw: RankingCloudbaseCollections,
  scope: RankingScope,
  score: ValidatedScoreReport,
  ownerId: string,
  acceptedAtMs: number,
  attachmentLimit: RankingRateLimit | undefined,
) {
  const claims = cloudbaseScoreClaimTransaction(raw)
  const prepared = await prepareScoreClaim(claims, scope, score, ownerId, acceptedAtMs)
  if (!prepared.ok) {
    throw new CommunityError('INVALID_SCORE', prepared.issue ? [prepared.issue] : undefined)
  }
  if (attachmentLimit && !await reserveRankingQuota(raw, scope, 'communityAttachment', ownerId, acceptedAtMs, attachmentLimit)) {
    throw new CommunityError('RATE_LIMITED')
  }
  if (prepared.data.newClaim) {
    await claims.insertScoreClaim(prepared.data.newClaim)
  }
}

export function isCurrentPublication(current: PostRecord | null, candidate: Pick<PostRecord, 'ownerId' | 'revision'>): current is PostRecord {
  return current?.state === 'published' && current.ownerId === candidate.ownerId && current.revision === candidate.revision
}

function imageProof(post: PostRecord, revision: number) {
  const proof = post.reviewPublication
  const ids = post.imageIds ?? []
  return proof?.revision === revision && isMediaImageIdList(ids)
    && proof.images.length === ids.length && proof.images.every(({ imageId }, index) => imageId === ids[index])
    ? proof
    : undefined
}

export async function readVerifiedImages(
  media: MediaTransaction,
  post: PostRecord,
  proofRevision: number,
  requested?: readonly string[],
): Promise<string[]> {
  const proof = imageProof(post, proofRevision)
  if (!proof) {
    return []
  }
  const checked = await Promise.all(proof.images.filter(({ imageId }) => !requested || requested.includes(imageId))
    .map(async ({ imageId, contentDigest }) => {
      const image = await media.getImage(imageId)
      if (image?.state !== 'bound' || image.ownerId !== post.ownerId || image.binding.postId !== post.postId
        || image.binding.revision !== post.revision || image.variants?.full.contentDigest !== contentDigest) {
        return null
      }
      const objects = await Promise.all(Object.values(image.variants).map(({ key }) => media.getObject(key)))
      return objects.every(object => object?.kind === 'derived' && object.cleanupAtMs === null
        && !object.cleanupPaused && !object.cleanupLease && !object.deleted)
        ? imageId
        : null
    }))
  return checked.filter((id): id is string => id !== null)
}

export function readVerifiedAttachment(post: PostRecord) {
  return imageProof(post, post.revision)?.attachment === true ? scoreAttachment(post.attachment) : undefined
}
