import type { CommunityImageVariant, CommunityImageView } from '../../shared/cloud/media.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { moderationCaseId } from '../../server/modules/moderation/index.ts'
import { appId } from './fixture.ts'

export const environmentId = 'fixture-env'
export const imageId = 'image-private'
export const postId = 'post-private'
export const reportId = 'report-private'
export const imagePath = `/v1/community/image/${imageId}`
export const imageToken = Buffer.alloc(32, 17).toString('base64url')
export const imageDigest = createHash('sha256').update(imageToken).digest('hex')
export const sessionId = 'a'.repeat(64)
export const ownerId = 'owner-a'
export const cosOrigin = 'https://images-123456.cos.ap-shanghai.myqcloud.com'
export const cosObjectPath = '/community-media/derived/private-object'
export const imageBytes = {
  full: Buffer.from('/9j/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64'),
  thumb: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'),
}

export interface Row {
  _id: string
  [field: string]: unknown
}

type ImageDocuments = Record<string, Row[]>
export type CosMode = 'normal' | 'badMime' | 'declaredOversize' | 'streamOversize' | 'short' | 'fault' | 'missingObject' | 'redirect' | 'encoded'

interface ImageOptions {
  view?: CommunityImageView
  state?: string
  variant?: CommunityImageVariant
}

const full = imageBytes.full
const thumb = imageBytes.thumb

export function imageDocuments({ view = 'public', state = view === 'public' ? 'published' : 'pending', variant = 'full' }: ImageOptions = {}): ImageDocuments {
  const expiresAtMs = Date.now() + 90_000
  const variants = {
    full: { key: `${cosObjectPath.slice(1)}/full`, mime: 'image/jpeg', sizeBytes: full.length, contentDigest: 'b'.repeat(64) },
    thumb: { key: `${cosObjectPath.slice(1)}/thumb`, mime: 'image/png', sizeBytes: thumb.length, contentDigest: 'c'.repeat(64) },
  }
  return {
    image_grants: [{
      _id: imageDigest,
      postId,
      view,
      variant,
      revision: 1,
      expiresAtMs,
      imageIds: [imageId],
      ...(view !== 'public' && { sessionId, userId: ownerId }),
      ...(view === 'report' && { reportId }),
    }],
    posts: [{ _id: postId, ownerId, revision: 1, state, imageIds: [imageId] }],
    sessions: [{ _id: sessionId, userId: ownerId, appId, environmentId, expiresAtMs, revokedAtMs: null }],
    maintainers: [{ _id: ownerId, enabled: true }],
    reports: [{ _id: reportId, targetId: postId, targetType: 'post' }],
    report_cases: [{ _id: moderationCaseId({ targetId: postId, targetType: 'post' }), targetId: postId, targetType: 'post', state: 'pending', targetRevision: 1 }],
    media_assets: [{
      _id: imageId,
      ownerId,
      draftId: 'draft-private',
      localImageId: 'local-private',
      state: 'bound',
      binding: { postId, revision: 1 },
      cleanupAtMs: null,
      sealed: null,
      variants,
    }],
    media_objects: Object.values(variants).map(({ key }) => ({
      _id: storageKey('object', environmentId, key),
      environmentId,
      key,
      cleanupAtMs: null,
      state: 'idle',
      kind: 'derived',
    })),
  }
}

export type { ImageDocuments }

export function cosFixture(mode: CosMode, path: string): Response {
  if (mode === 'fault') {
    throw new Error('private-cos-diagnostics')
  }
  if (mode === 'missingObject') {
    return new Response(null, { status: 404 })
  }
  if (mode === 'redirect') {
    return Response.redirect('https://untrusted.invalid/private')
  }
  const isThumb = path.endsWith('/thumb')
  const data = isThumb ? thumb : full
  const headers = {
    'content-type': mode === 'badMime' ? 'image/svg+xml' : isThumb ? 'image/png' : 'image/jpeg',
    'content-length': String(mode === 'declaredOversize' ? 5 * 1024 * 1024 + 1 : data.length),
    'content-encoding': mode === 'encoded' ? 'gzip' : 'identity',
    'set-cookie': 'cos-private-cookie=1',
  }
  const bytes = mode === 'streamOversize' ? Buffer.concat([data, data]) : mode === 'short' ? data.subarray(1) : data
  return new Response(new Uint8Array(bytes), { headers })
}
