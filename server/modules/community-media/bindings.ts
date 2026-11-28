import type { BoundImage, ImageBinding, MediaPost, SanitizedImage, SanitizedVariants } from './model.ts'
import type { MediaTransaction } from './ports.ts'
import type { UploadDependencies } from './uploads.ts'
import { isId, isImageIdList } from './internal.ts'
import { MediaError, mediaLimits, mediaObjectKey, sameBinding } from './model.ts'
import { scheduleObjectCleanup, unlinkSlot } from './uploads.ts'

interface BindPostImages {
  readonly ownerId: string
  readonly draftId: string
  readonly postId: string
  readonly expectedRevision: number
  readonly imageIds: readonly string[]
}

interface DerivationTarget extends ImageBinding {
  readonly imageId: string
}

type SanitizedMetadata = Omit<SanitizedImage, 'key'>
type DerivationResult = Readonly<Record<keyof SanitizedVariants, SanitizedMetadata>>

function removed(post: MediaPost): boolean {
  return post.state === 'deleted' || post.state === 'takenDown'
}

function derivationKeys(attemptId: string) {
  const prefix = mediaObjectKey('derived', attemptId)
  return { full: `${prefix}/full`, thumb: `${prefix}/thumb` } as const
}

async function currentBoundImage(tx: MediaTransaction, { postId, revision, imageId }: DerivationTarget): Promise<BoundImage | null> {
  const post = await tx.getPost(postId)
  if (!post || removed(post) || post.revision !== revision || !post.imageIds.includes(imageId)) {
    return null
  }
  const image = await tx.getImage(imageId)
  return image?.state === 'bound' && image.ownerId === post.ownerId && sameBinding(image.binding, postId, revision) ? image : null
}

async function retireBoundImage(tx: MediaTransaction, image: BoundImage, nowMs: number, objectCleanupAtMs: number) {
  if (image.sealed) {
    await scheduleObjectCleanup(tx, image.sealed.key, objectCleanupAtMs)
  }
  if (image.variants) {
    for (const { key } of Object.values(image.variants)) {
      const object = await tx.getObject(key)
      if (object?.kind === 'derived' && object.cleanupAtMs === null) {
        await tx.putObject({ ...object, cleanupAtMs: objectCleanupAtMs, evidence: { ...image.binding, imageId: image.imageId } })
      }
    }
  }
  await tx.putImage({
    state: 'retired',
    reason: 'removed',
    imageId: image.imageId,
    ownerId: image.ownerId,
    draftId: image.draftId,
    localImageId: image.localImageId,
    cleanupAtMs: nowMs + mediaLimits.metadataRetentionMs,
  })
}

function validDerivative(value: SanitizedMetadata | undefined): value is SanitizedMetadata {
  return !!value && (value.mime === 'image/jpeg' || value.mime === 'image/png')
    && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0 && value.sizeBytes <= mediaLimits.maxFullBytes
    && typeof value.contentDigest === 'string' && value.contentDigest.length === 64 && !/[^a-f\d]/.test(value.contentDigest)
}

export function createBindings({ store, now, randomId, objectLeaseMs }: Pick<UploadDependencies, 'store' | 'now' | 'randomId' | 'objectLeaseMs'>) {
  async function bindPostImages(tx: MediaTransaction, input: BindPostImages): Promise<void> {
    const { ownerId, draftId, postId, expectedRevision, imageIds } = input
    if (!isId(draftId) || !isId(postId) || !isImageIdList(imageIds)
      || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
      throw new MediaError('BAD_REQUEST')
    }
    const post = await tx.getPost(postId)
    if (post && post.ownerId !== ownerId) {
      throw new MediaError('NOT_FOUND')
    }
    if ((post?.revision ?? 0) !== expectedRevision || (post && post.state !== 'rejected' && post.state !== 'reviewUnavailable')) {
      throw new MediaError('CONFLICT')
    }
    const nowMs = now()
    const binding = { postId, revision: expectedRevision + 1 }
    for (const [index, imageId] of imageIds.entries()) {
      const image = await tx.getImage(imageId)
      const samePostImage = image?.state === 'bound' && post?.imageIds.includes(imageId)
        && sameBinding(image.binding, postId, expectedRevision)
      const readyInDraft = image?.state === 'ready' && image.draftId === draftId
      if (image?.ownerId !== ownerId || (!samePostImage && !readyInDraft)) {
        throw new MediaError('MEDIA_INVALID', [{ field: 'imageIds', index, reason: 'image-not-available' }])
      }
      if (image.state === 'ready' && image.cleanupAtMs <= nowMs) {
        throw new MediaError('UPLOAD_EXPIRED', [{ field: 'imageIds', index, reason: 'image-expired' }])
      }
      if (image.state === 'ready' || image.state === 'bound') {
        if (image.state === 'ready') {
          await unlinkSlot(tx, image)
        }
        await tx.putImage({
          imageId,
          ownerId,
          draftId: image.draftId,
          localImageId: image.localImageId,
          state: 'bound',
          binding,
          cleanupAtMs: null,
          sealed: image.sealed,
          variants: image.state === 'bound' ? image.variants : undefined,
        })
      }
    }
    for (const imageId of post?.imageIds ?? []) {
      if (!imageIds.includes(imageId)) {
        const image = await tx.getImage(imageId)
        if (image?.state === 'bound' && image.ownerId === ownerId && sameBinding(image.binding, postId, expectedRevision)) {
          await retireBoundImage(tx, image, nowMs, nowMs + mediaLimits.orphanGraceMs)
        }
      }
    }
  }

  async function releaseRemovedPostImages(tx: MediaTransaction, { postId, revision }: ImageBinding): Promise<void> {
    const post = await tx.getPost(postId)
    if (!post || post.revision !== revision || !removed(post)) {
      return
    }
    const nowMs = now()
    for (const imageId of post.imageIds) {
      const image = await tx.getImage(imageId)
      if (image?.state === 'bound' && image.ownerId === post.ownerId && sameBinding(image.binding, postId, revision)
        && !await tx.hasEvidenceHold({ postId, imageId, revision }, nowMs)) {
        await retireBoundImage(tx, image, nowMs, nowMs)
      }
    }
  }

  async function removePostImages(tx: MediaTransaction, { postId, revision }: ImageBinding): Promise<void> {
    const post = await tx.getPost(postId)
    if (!post || post.revision !== revision || removed(post) || !Number.isSafeInteger(revision + 1)) {
      throw new MediaError('CONFLICT')
    }
    const nowMs = now()
    for (const imageId of post.imageIds) {
      const image = await tx.getImage(imageId)
      if (image?.state !== 'bound' || image.ownerId !== post.ownerId || !sameBinding(image.binding, postId, revision)) {
        continue
      }
      if (image.variants && await tx.hasEvidenceHold({ postId, imageId, revision }, nowMs)) {
        await tx.putImage({ ...image, binding: { postId, revision: revision + 1 } })
      }
      else {
        await retireBoundImage(tx, image, nowMs, nowMs + mediaLimits.orphanGraceMs)
      }
    }
  }

  async function beginDerivation(target: DerivationTarget, stopAtMs = Number.MAX_SAFE_INTEGER) {
    const attemptId = randomId()
    const keys = derivationKeys(attemptId)
    return store.transaction(async (tx) => {
      const image = await currentBoundImage(tx, target)
      const nowMs = now()
      if (!image?.sealed || stopAtMs <= nowMs || (image.derivation && image.derivation.writeUntilMs > nowMs)) {
        return null
      }
      const writeUntilMs = nowMs + objectLeaseMs
      const source = await tx.getObject(image.sealed.key)
      if (source?.kind !== 'sealed' || source.outcome !== 'claimed' || source.cleanupAtMs !== null) {
        throw new MediaError('UNAVAILABLE')
      }
      await tx.putObject({ ...source, readUntilMs: Math.max(source.readUntilMs ?? 0, writeUntilMs) })
      for (const key of Object.values(keys)) {
        if (await tx.getObject(key)) {
          throw new MediaError('UNAVAILABLE')
        }
        await tx.putObject({ kind: 'derived', key, cleanupAtMs: writeUntilMs + mediaLimits.orphanGraceMs })
      }
      await tx.putImage({ ...image, derivation: { attemptId, writeUntilMs } })
      return { attemptId, writeUntilMs, sealed: image.sealed, keys }
    }, { stopAtMs })
  }

  async function commitDerivation(target: DerivationTarget, attemptId: string, result: DerivationResult, stopAtMs = Number.MAX_SAFE_INTEGER): Promise<boolean> {
    if (!validDerivative(result?.full) || !validDerivative(result?.thumb)) {
      throw new MediaError('MEDIA_INVALID')
    }
    return store.transaction(async (tx) => {
      const image = await currentBoundImage(tx, target)
      const nowMs = now()
      if (!image?.sealed || !image.derivation || image.derivation.attemptId !== attemptId
        || Math.min(image.derivation.writeUntilMs, stopAtMs) <= nowMs) {
        return false
      }
      const keys = derivationKeys(attemptId)
      for (const key of Object.values(keys)) {
        const object = await tx.getObject(key)
        if (object?.kind !== 'derived' || object.cleanupAtMs === null || object.cleanupLease || object.deleted) {
          throw new MediaError('UNAVAILABLE')
        }
        await tx.putObject({ ...object, cleanupAtMs: null })
      }
      const variants: SanitizedVariants = {
        full: { ...result.full, key: keys.full },
        thumb: { ...result.thumb, key: keys.thumb },
      }
      await scheduleObjectCleanup(tx, image.sealed.key, nowMs)
      await tx.putImage({ ...image, sealed: null, variants, derivation: undefined })
      return true
    }, { stopAtMs })
  }

  return { bindPostImages, removePostImages, releaseRemovedPostImages, beginDerivation, commitDerivation }
}
