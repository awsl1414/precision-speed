import type { ImageReservation, ImageUploadSlot, ReadyImageData } from '../../../shared/cloud/media.ts'
import type { MediaImage, ObjectMetadata, ReadyImage, ReservedImage } from './model.ts'
import type { MediaOptions, MediaTransaction, UploadPolicyInput } from './ports.ts'
import { inputFields, isId, isImageIdList, storageCall } from './internal.ts'
import { MediaError, mediaLimits, mediaObjectKey } from './model.ts'

export type UploadDependencies = MediaOptions & { now: () => number, randomId: () => string }

export async function unlinkSlot(tx: MediaTransaction, image: MediaImage) {
  const slots = await tx.getDraftSlots(image.ownerId, image.draftId)
  if (slots.some(slot => slot.imageId === image.imageId)) {
    await tx.putDraftSlots(image.ownerId, image.draftId, slots.filter(slot => slot.imageId !== image.imageId))
  }
}

export async function scheduleObjectCleanup(tx: MediaTransaction, key: string, cleanupAtMs: number) {
  const object = await tx.getObject(key)
  if (object?.cleanupAtMs === null && !object.cleanupPaused) {
    await tx.putObject({
      ...object,
      cleanupAtMs: object.kind === 'sealed' ? Math.max(cleanupAtMs, object.readUntilMs ?? 0) : cleanupAtMs,
    })
  }
}

async function releaseStaging(tx: MediaTransaction, image: ReservedImage | ReadyImage, nowMs: number) {
  const staging = await tx.getObject(image.stagingKey)
  if (staging?.kind === 'staging' && !staging.deleted && !staging.cleanupLease) {
    await tx.putObject({ ...staging, cleanupAtMs: Math.max(nowMs, staging.safeAfterMs) })
  }
}

export async function retireUpload(
  tx: MediaTransaction,
  image: ReservedImage | ReadyImage,
  nowMs: number,
  reason: 'cancelled' | 'expired',
) {
  await unlinkSlot(tx, image)
  await releaseStaging(tx, image, nowMs)
  if (image.state === 'ready') {
    await scheduleObjectCleanup(tx, image.sealed.key, nowMs)
  }
  await tx.putImage({
    imageId: image.imageId,
    ownerId: image.ownerId,
    draftId: image.draftId,
    localImageId: image.localImageId,
    state: 'retired',
    reason,
    cleanupAtMs: nowMs + mediaLimits.metadataRetentionMs,
  })
}

function actorId(ownerId: string | null): string {
  if (!ownerId) {
    throw new MediaError('AUTH_REQUIRED')
  }
  return ownerId
}

function reserveInput(input: unknown): { draftId: string, images: readonly ImageReservation[] } {
  const { draftId, images } = inputFields(input, ['draftId', 'images'])
  if (!isId(draftId) || !Array.isArray(images) || images.length > mediaLimits.imageCount) {
    throw new MediaError('BAD_REQUEST')
  }
  const localIds = new Set<string>()
  const reservations: ImageReservation[] = []
  for (const [index, item] of images.entries()) {
    const { localImageId, sizeBytes, mime } = inputFields(item, ['localImageId', 'sizeBytes', 'mime'], 'images', index)
    if (!isId(localImageId) || localIds.has(localImageId)) {
      throw new MediaError('BAD_REQUEST', [{ field: 'images', index, reason: 'invalid-local-image-id' }])
    }
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > mediaLimits.maxUploadBytes) {
      throw new MediaError('MEDIA_INVALID', [{ field: 'images', index, reason: 'invalid-size' }])
    }
    if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') {
      throw new MediaError('MEDIA_INVALID', [{ field: 'images', index, reason: 'invalid-mime' }])
    }
    localIds.add(localImageId)
    reservations.push({ localImageId, sizeBytes, mime })
  }
  return { draftId, images: reservations }
}

function readyData(image: ReadyImage): ReadyImageData {
  return { imageId: image.imageId, state: 'ready', expiresAtMs: image.cleanupAtMs }
}

function uploadedSlot(image: ReadyImage): ImageUploadSlot {
  return { localImageId: image.localImageId, imageId: image.imageId, uploaded: true, expiresAtMs: image.cleanupAtMs }
}

function currentUpload(image: MediaImage | null, ownerId: string, draftId: string, nowMs: number): ReservedImage | ReadyImage {
  if (!image || image.ownerId !== ownerId || image.draftId !== draftId) {
    throw new MediaError('NOT_FOUND')
  }
  if (image.state === 'retired' || image.state === 'bound' || image.cleanupAtMs <= nowMs) {
    throw new MediaError('UPLOAD_EXPIRED')
  }
  return image
}

function validMetadata(metadata: ObjectMetadata | null, sizeBytes: number): metadata is ObjectMetadata {
  return metadata !== null && metadata.sizeBytes === sizeBytes
    && typeof metadata.etag === 'string' && metadata.etag.length <= 512
    && !/[\s\p{Cc}]/u.test(metadata.etag) && /^(?:"[^"]+"|[\w-]+)$/.test(metadata.etag)
}

export function createUploads({ store, storage, bucket, uploadSafetyMs, objectLeaseMs, now, randomId }: UploadDependencies) {
  async function reserveImages(owner: string | null, input: unknown): Promise<{ slots: readonly ImageUploadSlot[] }> {
    const ownerId = actorId(owner)
    const { draftId, images } = reserveInput(input)
    if (!images.length) {
      return { slots: [] }
    }
    const reservations = await store.transaction(async (tx) => {
      const nowMs = now()
      const active = new Map<string, ReservedImage | ReadyImage>()
      for (const slot of await tx.getDraftSlots(ownerId, draftId)) {
        const image = await tx.getImage(slot.imageId)
        if (image?.state === 'reserved' || image?.state === 'ready') {
          if (image.cleanupAtMs > nowMs) {
            active.set(slot.localImageId, image)
          }
          else {
            await retireUpload(tx, image, nowMs, 'expired')
          }
        }
      }
      const reservations: { image: ReservedImage | ReadyImage, policy?: UploadPolicyInput }[] = []
      for (const reservation of images) {
        let image = active.get(reservation.localImageId)
        if (image && (image.sizeBytes !== reservation.sizeBytes || image.mime !== reservation.mime)) {
          throw new MediaError('CONFLICT', [{ field: 'images', index: reservations.length, reason: 'reservation-changed' }])
        }
        if (!image) {
          if (active.size >= mediaLimits.imageCount) {
            throw new MediaError('BAD_REQUEST', [{ field: 'images', index: reservations.length, reason: 'draft-image-limit' }])
          }
          const imageId = randomId()
          const stagingKey = mediaObjectKey('staging', randomId())
          if (await tx.getImage(imageId) || await tx.getObject(stagingKey)) {
            throw new MediaError('UNAVAILABLE')
          }
          const uploadUntilMs = nowMs + mediaLimits.uploadLeaseMs
          image = { ...reservation, imageId, ownerId, draftId, stagingKey, uploadUntilMs, state: 'reserved', cleanupAtMs: uploadUntilMs }
          await tx.putImage(image)
          await tx.putObject({ kind: 'staging', key: stagingKey, cleanupAtMs: uploadUntilMs, safeAfterMs: nowMs })
          active.set(reservation.localImageId, image)
        }
        if (image.state === 'ready') {
          reservations.push({ image })
          continue
        }

        const staging = await tx.getObject(image.stagingKey)
        if (staging?.kind !== 'staging' || staging.deleted || staging.cleanupLease) {
          throw new MediaError('UNAVAILABLE')
        }
        const expiresAtMs = Math.min(nowMs + mediaLimits.policyMs, image.uploadUntilMs)
        const safeAfterMs = Math.max(staging.safeAfterMs, expiresAtMs + uploadSafetyMs)
        await tx.putObject({ ...staging, safeAfterMs, cleanupAtMs: Math.max(image.uploadUntilMs, safeAfterMs) })
        reservations.push({
          image,
          policy: {
            bucket,
            expiresAtMs,
            contentLengthRange: [1, mediaLimits.maxUploadBytes],
            fixedFields: { 'key': image.stagingKey, 'Content-Type': image.mime, 'success_action_status': '204' },
          },
        })
      }
      await tx.putDraftSlots(ownerId, draftId, [...active.values()].map(({ localImageId, imageId }) => ({ localImageId, imageId })))
      return reservations
    })

    const slots: ImageUploadSlot[] = []
    for (const { image, policy } of reservations) {
      const signed = policy && await storageCall(() => storage.signPost(policy))
      const slot = await store.transaction(async (tx): Promise<ImageUploadSlot> => {
        const nowMs = now()
        const current = currentUpload(await tx.getImage(image.imageId), ownerId, draftId, nowMs)
        if (current.state === 'ready') {
          return uploadedSlot(current)
        }
        if (!policy || !signed || policy.expiresAtMs <= nowMs) {
          throw new MediaError('UPLOAD_EXPIRED')
        }
        return {
          localImageId: current.localImageId,
          imageId: current.imageId,
          uploaded: false,
          expiresAtMs: policy.expiresAtMs,
          uploadUrl: signed.uploadUrl,
          formFields: { ...signed.formFields, ...policy.fixedFields },
        }
      })
      slots.push(slot)
    }
    return { slots }
  }

  async function completeImage(owner: string | null, input: unknown): Promise<ReadyImageData> {
    const ownerId = actorId(owner)
    const { draftId, imageId } = inputFields(input, ['draftId', 'imageId'])
    if (!isId(draftId) || !isId(imageId)) {
      throw new MediaError('BAD_REQUEST')
    }
    const image = await store.transaction(async tx => currentUpload(await tx.getImage(imageId), ownerId, draftId, now()))
    if (image.state === 'ready') {
      return readyData(image)
    }
    const source = await storageCall(() => storage.head(image.stagingKey))
    const key = mediaObjectKey('sealed', randomId())
    const attempt = await store.transaction(async (tx) => {
      const nowMs = now()
      const current = currentUpload(await tx.getImage(imageId), ownerId, draftId, nowMs)
      if (current.state === 'ready') {
        return current
      }
      if (!validMetadata(source, current.sizeBytes)) {
        throw new MediaError('MEDIA_INVALID')
      }
      const staging = await tx.getObject(current.stagingKey)
      if (await tx.getObject(key) || staging?.kind !== 'staging' || staging.deleted || staging.cleanupLease) {
        throw new MediaError('UNAVAILABLE')
      }
      const writeUntilMs = Math.min(nowMs + objectLeaseMs, current.uploadUntilMs)
      const safeAfterMs = Math.max(staging.safeAfterMs, writeUntilMs)
      await tx.putObject({ ...staging, safeAfterMs, cleanupAtMs: Math.max(current.uploadUntilMs, safeAfterMs) })
      const attempt = {
        kind: 'sealed',
        key,
        imageId,
        sourceETag: source.etag,
        writeUntilMs,
        outcome: 'pending',
        cleanupAtMs: writeUntilMs + mediaLimits.orphanGraceMs,
      } as const
      await tx.putObject(attempt)
      return attempt
    })
    if ('state' in attempt) {
      return readyData(attempt)
    }

    let sealed: ObjectMetadata | null = null
    let failure: MediaError | undefined
    try {
      const result = await storageCall(() => storage.copyIfMatch({
        sourceKey: image.stagingKey,
        destinationKey: key,
        sourceETag: attempt.sourceETag,
        writeUntilMs: attempt.writeUntilMs,
      }))
      if (result === 'copied') {
        sealed = await storageCall(() => storage.head(key))
      }
    }
    catch {
      failure = new MediaError('UNAVAILABLE')
    }

    const result = await store.transaction(async (tx) => {
      const nowMs = now()
      const current = await tx.getImage(imageId)
      const recorded = await tx.getObject(key)
      if (recorded?.kind !== 'sealed' || recorded.outcome !== 'pending' || recorded.deleted || recorded.cleanupLease) {
        return { error: new MediaError('UPLOAD_EXPIRED') }
      }
      if (current?.state === 'ready' && current.cleanupAtMs > nowMs) {
        await tx.putObject({ ...recorded, outcome: 'abandoned' })
        return { data: readyData(current) }
      }
      if (current?.state !== 'reserved' || current.cleanupAtMs <= nowMs || recorded.writeUntilMs <= nowMs) {
        await tx.putObject({ ...recorded, outcome: 'abandoned' })
        return { error: new MediaError('UPLOAD_EXPIRED') }
      }
      if (!validMetadata(sealed, current.sizeBytes)) {
        await tx.putObject({ ...recorded, outcome: 'abandoned' })
        return { error: failure ?? new MediaError('MEDIA_INVALID') }
      }
      const ready: ReadyImage = {
        ...current,
        state: 'ready',
        sealed: { ...sealed, key },
        cleanupAtMs: nowMs + mediaLimits.readyMs,
      }
      await tx.putObject({ ...recorded, outcome: 'claimed', cleanupAtMs: null })
      await tx.putImage(ready)
      await releaseStaging(tx, ready, nowMs)
      return { data: readyData(ready) }
    })
    if (result.error) {
      throw result.error
    }
    return result.data
  }

  async function cancelImages(owner: string | null, input: unknown): Promise<{ cancelledImageIds: readonly string[] }> {
    const ownerId = actorId(owner)
    const { draftId, imageIds } = inputFields(input, ['draftId', 'imageIds'])
    if (!isId(draftId) || !isImageIdList(imageIds)) {
      throw new MediaError('BAD_REQUEST')
    }
    return store.transaction(async (tx) => {
      const nowMs = now()
      const cancelledImageIds: string[] = []
      for (const imageId of imageIds) {
        const image = await tx.getImage(imageId)
        if (image?.ownerId !== ownerId || image.draftId !== draftId) {
          continue
        }
        if ((image.state === 'reserved' || image.state === 'ready') && image.cleanupAtMs > nowMs) {
          await retireUpload(tx, image, nowMs, 'cancelled')
          cancelledImageIds.push(imageId)
        }
        else if (image.state === 'retired' && image.reason === 'cancelled') {
          cancelledImageIds.push(imageId)
        }
      }
      return { cancelledImageIds }
    })
  }

  return { reserveImages, completeImage, cancelImages }
}
