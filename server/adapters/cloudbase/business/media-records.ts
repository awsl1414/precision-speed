import type { DraftSlot, ImageBinding, ImageGrant, MediaImage, MediaObject, MediaPost, MediaViewerSession, SanitizedImage, SealedImage } from '../../../modules/community-media/index.ts'
import { createHash } from 'node:crypto'
import { isMediaId, isMediaImageIdList, isMediaObjectKey, mediaLimits } from '../../../modules/community-media/index.ts'

export interface CloudbaseMediaScope {
  readonly appId: string
  readonly environmentId: string
}

export type MediaDocument = Record<string, unknown>
export const expiringImageStates = ['reserved', 'ready', 'retired'] as const

export function invalidMediaRecord(): never {
  throw new Error('媒体数据库返回了无效记录')
}

export function record(value: unknown): MediaDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as MediaDocument : invalidMediaRecord()
}

export function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalidMediaRecord()
}

export function id(value: unknown): string {
  return isMediaId(value) ? value : invalidMediaRecord()
}

export function digest(value: unknown): string {
  return typeof value === 'string' && /^[\da-f]{64}$/.test(value) ? value : invalidMediaRecord()
}

export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalidMediaRecord()
}

export function oneOf<const Choices extends readonly string[]>(value: unknown, ...choices: Choices): Choices[number] {
  return choices.find(choice => choice === value) ?? invalidMediaRecord()
}

export function objectKey(value: unknown, prefix?: string): string {
  return typeof value === 'string' && isMediaObjectKey(value) && (!prefix || value.startsWith(`community-media/${prefix}/`))
    ? value
    : invalidMediaRecord()
}

function boolean(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalidMediaRecord()
}

function optional<T>(value: unknown, decode: (value: unknown) => T): T | undefined {
  return value === undefined ? undefined : decode(value)
}

export function storageKey(kind: 'draft' | 'slot' | 'object', ...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify([`precision.media.${kind}.v1`, ...parts])).digest('hex')
}

export function fields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>
}

function binding(value: unknown): ImageBinding {
  const row = record(value)
  return { postId: id(row.postId), revision: integer(row.revision, 1) }
}

function etag(value: unknown): string {
  return typeof value === 'string' && value.length <= 512 && !/[\s\p{Cc}]/u.test(value) && /^(?:"[^"]+"|[\w-]+)$/.test(value)
    ? value
    : invalidMediaRecord()
}

function sealed(value: unknown): SealedImage {
  const row = record(value)
  return { key: objectKey(row.key, 'sealed'), etag: etag(row.etag), sizeBytes: integer(row.sizeBytes, 1, mediaLimits.maxUploadBytes) }
}

function sanitized(value: unknown, variant: 'thumb' | 'full'): SanitizedImage {
  const row = record(value)
  const key = objectKey(row.key, 'derived')
  if (!key.endsWith(`/${variant}`)) {
    invalidMediaRecord()
  }
  return {
    key,
    mime: oneOf(row.mime, 'image/jpeg', 'image/png'),
    sizeBytes: integer(row.sizeBytes, 1, mediaLimits.maxFullBytes),
    contentDigest: digest(row.contentDigest),
  }
}

export function readImage(imageId: string, row: MediaDocument): MediaImage {
  const identity = { imageId: id(imageId), ownerId: id(row.ownerId), draftId: id(row.draftId), localImageId: id(row.localImageId) }
  const state = oneOf(row.state, ...expiringImageStates, 'bound')
  if (state === 'bound') {
    if (row.cleanupAtMs !== null) {
      invalidMediaRecord()
    }
    return {
      ...identity,
      state,
      binding: binding(row.binding),
      cleanupAtMs: null,
      sealed: row.sealed === null ? null : sealed(row.sealed),
      ...fields({
        variants: optional(row.variants, (value) => {
          const variants = record(value)
          return { thumb: sanitized(variants.thumb, 'thumb'), full: sanitized(variants.full, 'full') }
        }),
        derivation: optional(row.derivation, (value) => {
          const lease = record(value)
          return { attemptId: id(lease.attemptId), writeUntilMs: integer(lease.writeUntilMs) }
        }),
      }),
    }
  }
  const cleanupAtMs = integer(row.cleanupAtMs)
  if (state === 'retired') {
    return { ...identity, state, cleanupAtMs, reason: oneOf(row.reason, 'cancelled', 'expired', 'removed') }
  }
  const upload = {
    ...identity,
    cleanupAtMs,
    stagingKey: objectKey(row.stagingKey, 'staging'),
    sizeBytes: integer(row.sizeBytes, 1, mediaLimits.maxUploadBytes),
    mime: oneOf(row.mime, 'image/jpeg', 'image/png', 'image/webp'),
    uploadUntilMs: integer(row.uploadUntilMs),
  }
  if (state === 'reserved') {
    return { ...upload, state }
  }
  const source = sealed(row.sealed)
  return source.sizeBytes === upload.sizeBytes ? { ...upload, state, sealed: source } : invalidMediaRecord()
}

export function objectState(object: Pick<MediaObject, 'cleanupAtMs'>): 'scheduled' | 'idle' {
  return object.cleanupAtMs === null ? 'idle' : 'scheduled'
}

export function readObject(key: string, row: MediaDocument): MediaObject {
  const kind = oneOf(row.kind, 'staging', 'sealed', 'derived', 'orphan')
  if (row.key !== objectKey(key, kind === 'orphan' ? undefined : kind)) {
    invalidMediaRecord()
  }
  const cleanupLease = optional(row.cleanupLease, (value) => {
    const lease = record(value)
    return { id: id(lease.id), untilMs: integer(lease.untilMs) }
  })
  const cleanupPaused = optional(row.cleanupPaused, boolean)
  const failures = optional(row.failures, integer)
  if (row.deleted !== undefined && row.deleted !== true) {
    invalidMediaRecord()
  }
  const cleanupAtMs = row.cleanupAtMs === null ? null : integer(row.cleanupAtMs)
  const deleted: true | undefined = row.deleted
  const common = { key, cleanupAtMs, ...fields({ cleanupLease, cleanupPaused, failures, deleted }) }
  if (row.state !== objectState(common)
    || (cleanupLease && cleanupLease.untilMs !== cleanupAtMs)
    || (cleanupPaused && cleanupAtMs !== null)) {
    invalidMediaRecord()
  }
  switch (kind) {
    case 'staging': return { ...common, kind, safeAfterMs: integer(row.safeAfterMs) }
    case 'sealed': return {
      ...common,
      kind,
      imageId: id(row.imageId),
      sourceETag: etag(row.sourceETag),
      writeUntilMs: integer(row.writeUntilMs),
      outcome: oneOf(row.outcome, 'pending', 'claimed', 'abandoned'),
      ...fields({ readUntilMs: optional(row.readUntilMs, integer) }),
    }
    case 'derived': return {
      ...common,
      kind,
      ...fields({ evidence: optional(row.evidence, value => ({ ...binding(value), imageId: id(record(value).imageId) })) }),
    }
    case 'orphan': return { ...common, kind }
  }
}

export function readGrant(key: string, row: MediaDocument): ImageGrant {
  const view = oneOf(row.view, 'public', 'mine', 'report')
  if (!isMediaImageIdList(row.imageIds, 1)) {
    invalidMediaRecord()
  }
  const common = {
    digest: digest(key),
    expiresAtMs: integer(row.expiresAtMs),
    postId: id(row.postId),
    revision: integer(row.revision, 1),
    imageIds: row.imageIds,
    variant: oneOf(row.variant, 'thumb', 'full'),
  }
  if (view === 'public') {
    if (row.sessionId !== undefined || row.userId !== undefined || row.reportId !== undefined) {
      invalidMediaRecord()
    }
    return { ...common, view }
  }
  const sessionId = digest(row.sessionId)
  const userId = id(row.userId)
  if (view === 'report') {
    return { ...common, view, sessionId, userId, reportId: id(row.reportId) }
  }
  return row.reportId === undefined ? { ...common, view, sessionId, userId } : invalidMediaRecord()
}

export function readPost(postId: string, row: MediaDocument): MediaPost {
  const imageIds = row.imageIds === undefined ? [] : row.imageIds
  if (!isMediaImageIdList(imageIds)) {
    invalidMediaRecord()
  }
  return {
    postId,
    ownerId: id(row.ownerId),
    revision: integer(row.revision, 1),
    state: oneOf(row.state, 'pending', 'published', 'rejected', 'reviewUnavailable', 'takenDown', 'deleted'),
    imageIds,
  }
}

export function readSession(row: MediaDocument, scope: CloudbaseMediaScope): MediaViewerSession | null {
  return row.appId === scope.appId && row.environmentId === scope.environmentId
    ? { userId: id(row.userId), expiresAtMs: integer(row.expiresAtMs), revokedAtMs: row.revokedAtMs === null ? null : integer(row.revokedAtMs) }
    : null
}

export function readSlot(row: MediaDocument, ownerId: string, draftId: string, localImageId: string): DraftSlot {
  if (row.kind !== 'slot' || row.ownerId !== ownerId || row.draftId !== draftId || row.localImageId !== localImageId) {
    invalidMediaRecord()
  }
  oneOf(row.state, 'reserved', 'ready')
  objectKey(row.stagingKey, 'staging')
  integer(row.uploadUntilMs)
  integer(row.cleanupAtMs)
  return { localImageId, imageId: id(row.imageId) }
}
