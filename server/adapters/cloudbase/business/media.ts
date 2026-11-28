import type { CloudErrorCode, CloudFailureV1, CloudIssueV1 } from '../../../../shared/cloud/index.ts'
import type { CommunityMediaDataByOperation, CommunityMediaOperation, ImageUploadSlot } from '../../../../shared/cloud/media.ts'
import type { createCommunityMedia } from '../../../modules/community-media/index.ts'
import type { IdentityPort, TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { WireRequest } from './request.ts'
import { isMediaId, MediaError, mediaLimits } from '../../../modules/community-media/index.ts'
import { hashIdentitySessionToken } from '../../../modules/identity/index.ts'

export type MediaPort = Pick<ReturnType<typeof createCommunityMedia>, 'reserveImages' | 'completeImage' | 'cancelImages' | 'issueImageGrant'>
type MediaWireRequest = WireRequest & { op: CommunityMediaOperation }
type MediaResult = { ok: true, data: CommunityMediaDataByOperation[CommunityMediaOperation] } | { ok: false, error: CloudFailureV1['error'] }

const inputKeys = {
  'community.reserveImages': ['draftId', 'images'],
  'community.completeImage': ['draftId', 'imageId'],
  'community.cancelImages': ['draftId', 'imageIds'],
  'community.imageGrant': ['postId', 'imageIds', 'variant', 'view', 'reportId'],
} satisfies Record<CommunityMediaOperation, readonly string[]>

const mediaErrorCodes = new Set<MediaError['code']>(['BAD_REQUEST', 'AUTH_REQUIRED', 'NOT_FOUND', 'CONFLICT', 'MEDIA_INVALID', 'UPLOAD_EXPIRED', 'UNAVAILABLE'])
const inputReasons = new Set(['invalid-object', 'unknown-field'])
const imageReasons = new Set([...inputReasons, 'invalid-local-image-id', 'invalid-size', 'invalid-mime', 'reservation-changed', 'draft-image-limit'])
const mutationWindowMs = 7 * 24 * 60 * 60_000
const mutationClockSkewMs = 5 * 60_000
const uploadFields = [
  'key',
  'Content-Type',
  'success_action_status',
  'acl',
  'policy',
  'q-sign-algorithm',
  'q-ak',
  'q-key-time',
  'q-signature',
  'x-cos-security-token',
]

export function isMediaRequest(request: WireRequest): request is MediaWireRequest {
  return Object.hasOwn(inputKeys, request.op)
}

function failure(code: CloudErrorCode, issues: CloudIssueV1[] = []): MediaResult {
  return { ok: false, error: { code, retryable: code === 'UNAVAILABLE', ...(issues.length ? { issues } : {}) } }
}

function badRequest(field: string, reason: string): MediaResult {
  return failure('BAD_REQUEST', [{ field, reason }])
}

function projectIssue({ field, reason, index }: CloudIssueV1): CloudIssueV1[] {
  if (field === 'input' && inputReasons.has(reason) && index === undefined) {
    return [{ field, reason }]
  }
  if (field === 'images' && imageReasons.has(reason)
    && typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < mediaLimits.imageCount) {
    return [{ field, reason, index }]
  }
  return []
}

function projectSlot(slot: ImageUploadSlot): ImageUploadSlot {
  const { localImageId, imageId, expiresAtMs, uploaded } = slot
  if (uploaded) {
    return { localImageId, imageId, expiresAtMs, uploaded }
  }
  const { uploadUrl, formFields } = slot
  return {
    localImageId,
    imageId,
    expiresAtMs,
    uploaded,
    uploadUrl,
    formFields: Object.fromEntries(uploadFields
      .filter(key => Object.hasOwn(formFields, key) && typeof formFields[key] === 'string')
      .map(key => [key, formFields[key]])),
  }
}

export async function handleMediaRequest(
  { op, input, sessionToken, mutation }: MediaWireRequest,
  context: TrustedIdentityContext,
  identity: IdentityPort,
  serverTimeMs: number,
  mediaForRequest: () => MediaPort | undefined,
): Promise<MediaResult> {
  const allowed: readonly string[] = inputKeys[op]
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) {
    return badRequest('input', 'unknown_field')
  }
  const grant = op === 'community.imageGrant'
  const view = input.view
  if (grant) {
    if (mutation !== undefined) {
      return badRequest('mutation', 'unexpected_mutation')
    }
    if (view !== 'public' && view !== 'mine' && view !== 'report') {
      return badRequest('view', 'invalid')
    }
  }
  else if (!mutation || !isMediaId(mutation.requestId)) {
    return badRequest('mutation', mutation ? 'invalid_mutation' : 'required')
  }
  else if (mutation.startedAtMs <= serverTimeMs - mutationWindowMs || mutation.startedAtMs > serverTimeMs + mutationClockSkewMs) {
    return failure('REQUEST_EXPIRED')
  }

  try {
    const media = mediaForRequest()
    if (!media) {
      return failure('UNAVAILABLE')
    }
    let userId: string | undefined
    let sessionId: string | undefined
    if (!grant || view !== 'public') {
      if (!context.openId || !sessionToken) {
        return failure('AUTH_REQUIRED')
      }
      const session = view === 'report'
        ? await identity.requireMaintainer(context, sessionToken)
        : await identity.authenticate(context, sessionToken)
      if (!session.ok) {
        return failure(session.code)
      }
      userId = session.data.userId
      sessionId = grant ? hashIdentitySessionToken(sessionToken) : undefined
    }

    switch (op) {
      case 'community.reserveImages': {
        const { slots } = await media.reserveImages(userId ?? null, input)
        return { ok: true, data: { slots: slots.map(projectSlot) } }
      }
      case 'community.completeImage': {
        const { imageId, state, expiresAtMs } = await media.completeImage(userId ?? null, input)
        return { ok: true, data: { imageId, state, expiresAtMs } }
      }
      case 'community.cancelImages': {
        const { cancelledImageIds } = await media.cancelImages(userId ?? null, input)
        return { ok: true, data: { cancelledImageIds: [...cancelledImageIds] } }
      }
      case 'community.imageGrant': {
        const { token, expiresAtMs, images } = await media.issueImageGrant(sessionId, input)
        return { ok: true, data: { token, expiresAtMs, images: images.map(({ imageId, url }) => ({ imageId, url })) } }
      }
    }
  }
  catch (error) {
    if (error instanceof MediaError && mediaErrorCodes.has(error.code)) {
      return failure(error.code, error.issues?.flatMap(projectIssue))
    }
    return failure('UNAVAILABLE')
  }
}
