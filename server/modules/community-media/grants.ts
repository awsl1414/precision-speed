import type { CommunityImageVariant, ImageGrantData, ImageGrantInput } from '../../../shared/cloud/media.ts'
import type { ImageGrant, MediaPost } from './model.ts'
import type { MediaTransaction } from './ports.ts'
import type { UploadDependencies } from './uploads.ts'
import { inputFields, isId, isImageIdList, tokenDigest } from './internal.ts'
import { MediaError, mediaLimits, sameBinding } from './model.ts'

type ViewerScope = Pick<ImageGrant, 'view' | 'sessionId' | 'reportId' | 'userId'>

export type ImageReadAuthorization
  = | { readonly status: 200, readonly objectKey: string, readonly mime: 'image/jpeg' | 'image/png', readonly sizeBytes: number }
    | { readonly status: 404 | 503 }

function isVariant(value: unknown): value is CommunityImageVariant {
  return value === 'full' || value === 'thumb'
}

function grantInput(input: unknown): ImageGrantInput {
  const { postId, imageIds, variant, view, reportId } = inputFields(input, ['postId', 'imageIds', 'variant', 'view', 'reportId'])
  if (!isId(postId) || !isImageIdList(imageIds, 1) || !isVariant(variant)) {
    throw new MediaError('BAD_REQUEST')
  }
  if (view === 'report' && isId(reportId)) {
    return { postId, imageIds, variant, view, reportId }
  }
  if ((view === 'public' || view === 'mine') && reportId === undefined) {
    return { postId, imageIds, variant, view }
  }
  throw new MediaError('BAD_REQUEST')
}

async function verifyViewer(tx: MediaTransaction, scope: ViewerScope, post: MediaPost, nowMs: number): Promise<ViewerScope> {
  if (scope.view === 'public') {
    if (post.state !== 'published') {
      throw new MediaError('NOT_FOUND')
    }
    return { view: 'public' }
  }
  const session = scope.sessionId && await tx.getSession(scope.sessionId)
  if (!session || session.revokedAtMs !== null || session.expiresAtMs <= nowMs
    || (scope.userId !== undefined && scope.userId !== session.userId)) {
    throw new MediaError('AUTH_REQUIRED')
  }
  if (scope.view === 'mine') {
    if (post.ownerId !== session.userId || post.state === 'deleted' || post.state === 'takenDown') {
      throw new MediaError('NOT_FOUND')
    }
  }
  else {
    if (!scope.reportId || !await tx.isMaintainer(session.userId)) {
      throw new MediaError('NOT_FOUND')
    }
    const report = await tx.getReport(scope.reportId, nowMs)
    if (report?.targetType !== 'post' || report.targetId !== post.postId) {
      throw new MediaError('NOT_FOUND')
    }
  }
  return { ...scope, userId: session.userId }
}

export function createGrants({ store, now, randomId, downloadBaseUrl }: UploadDependencies) {
  async function issueImageGrant(sessionId: string | undefined, input: unknown): Promise<ImageGrantData> {
    const { postId, imageIds, variant, view, reportId } = grantInput(input)
    const token = randomId()
    const digest = tokenDigest(token)
    const expiresAtMs = await store.transaction(async (tx) => {
      const nowMs = now()
      const post = await tx.getPost(postId)
      if (!post || !imageIds.every(imageId => post.imageIds.includes(imageId))) {
        throw new MediaError('NOT_FOUND')
      }
      const scope = await verifyViewer(tx, { view, sessionId, reportId }, post, nowMs)
      for (const imageId of imageIds) {
        const image = await tx.getImage(imageId)
        if (image?.state !== 'bound' || image.ownerId !== post.ownerId || !sameBinding(image.binding, postId, post.revision)) {
          throw new MediaError('NOT_FOUND')
        }
      }
      if (await tx.getGrant(digest)) {
        throw new MediaError('UNAVAILABLE')
      }
      const expiresAtMs = nowMs + mediaLimits.grantMs
      await tx.putGrant({ ...scope, digest, postId, revision: post.revision, imageIds: [...imageIds], variant, expiresAtMs })
      return expiresAtMs
    })
    return {
      token,
      expiresAtMs,
      images: imageIds.map(imageId => ({ imageId, url: `${downloadBaseUrl}/${variant}/${imageId}` })),
    }
  }

  async function authorizeImageRead(input: { token: unknown, imageId: unknown, variant: unknown }): Promise<ImageReadAuthorization> {
    const { token, imageId, variant } = input
    if (!isId(token) || !isId(imageId) || !isVariant(variant)) {
      return { status: 404 }
    }
    try {
      return await store.transaction(async (tx): Promise<ImageReadAuthorization> => {
        const nowMs = now()
        const grant = await tx.getGrant(tokenDigest(token))
        if (!grant || grant.expiresAtMs <= nowMs || grant.variant !== variant || !grant.imageIds.includes(imageId)) {
          return { status: 404 }
        }
        const post = await tx.getPost(grant.postId)
        if (!post || post.revision !== grant.revision || !post.imageIds.includes(imageId)) {
          return { status: 404 }
        }
        await verifyViewer(tx, grant, post, nowMs)
        const image = await tx.getImage(imageId)
        if (image?.state !== 'bound' || image.ownerId !== post.ownerId || !sameBinding(image.binding, post.postId, post.revision)) {
          return { status: 404 }
        }
        const sanitized = image.variants?.[variant]
        if (!sanitized) {
          return { status: 404 }
        }
        const object = await tx.getObject(sanitized.key)
        if (object?.kind !== 'derived' || object.cleanupAtMs !== null || object.cleanupPaused || object.deleted) {
          return { status: 404 }
        }
        return { status: 200, objectKey: sanitized.key, mime: sanitized.mime, sizeBytes: sanitized.sizeBytes }
      })
    }
    catch (error) {
      return { status: error instanceof MediaError && (error.code === 'AUTH_REQUIRED' || error.code === 'NOT_FOUND') ? 404 : 503 }
    }
  }

  return { issueImageGrant, authorizeImageRead }
}
