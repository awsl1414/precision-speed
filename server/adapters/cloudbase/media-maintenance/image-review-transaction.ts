import type { ImageReviewInboxEntry, ImageReviewPost, ImageReviewSubmissionTransaction, ImageReviewTransaction, ImageReviewWork } from '../../../modules/community-media-review/index.ts'
import type { MediaTransaction } from '../../../modules/community-media/index.ts'
import type { CommunityTransaction, PostRecord } from '../../../modules/community/contracts.ts'
import type { CloudbaseMediaScope, MediaDocument } from '../business/media-records.ts'
import type { CloudbaseImageReviewSubmissionCollections, NodeImageReviewCollections } from './image-review-database.ts'
import { isDeepStrictEqual } from 'node:util'
import { scoreAttachment } from '../../../modules/community-author/index.ts'
import { isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { attachPublicTopics, publicTopicReferences } from '../../../modules/community-topics/index.ts'
import { CommunityError } from '../../../modules/community/contracts.ts'
import { readCloudbasePost, readCloudbaseReviewFailure } from '../business/community-store.ts'
import { digest, id, integer, readPost } from '../business/media-records.ts'
import { cloudbaseMediaTransaction } from '../business/media-store.ts'
import { cloudbaseTopicTransaction } from '../business/topic-store.ts'
import { getReviewDocument, nodeImageReviewCollections } from './image-review-database.ts'
import { inReviewScope, invalidReviewRecord, readInbox, readTrace, readWork, reviewScopeFields } from './image-review-records.ts'

type Document = MediaDocument & { _id: string }
type WorkAccess = Pick<ImageReviewSubmissionTransaction, 'getWork' | 'insertWork' | 'putWork'>
type ReadWork = (id: string) => Promise<MediaDocument | null>

function pointCache<Name extends string>(load: (name: Name, id: string) => Promise<MediaDocument | null>) {
  const snapshots = new Map<string, Promise<MediaDocument | null>>()
  const staged = new Map<string, { name: Name, id: string, data: Document }>()
  const key = (name: Name, id: string) => `${name}/${id}`

  return {
    async get(name: Name, id: string) {
      const address = key(name, id)
      let row = snapshots.get(address)
      if (!row) {
        row = load(name, id)
        snapshots.set(address, row)
      }
      return staged.get(address)?.data ?? row
    },
    set(name: Name, id: string, data: MediaDocument) {
      staged.set(key(name, id), { name, id, data: { ...data, _id: id } })
    },
    async flush(write: (name: Name, id: string, data: Document, exists: boolean) => Promise<void>) {
      // CloudBase 点读仍可能返回事务快照。合并本轮中间状态后，每个文档只发一次写入。
      for (const { name, id, data } of staged.values()) {
        const original = await snapshots.get(key(name, id))
        if (original === undefined) {
          invalidReviewRecord()
        }
        if (!isDeepStrictEqual(data, original)) {
          await write(name, id, data, original !== null)
        }
      }
    },
  }
}

async function writeWorkDocument(raw: CloudbaseImageReviewSubmissionCollections, key: string, data: Document, exists: boolean) {
  const collection = raw.collection('work_items')
  if (!exists) {
    const { _id } = await collection.add({ data })
    if (_id !== key) {
      invalidReviewRecord()
    }
  }
  else {
    const { _id, ...replacement } = data
    const result = await collection.doc(_id).set({ data: replacement })
    if (result._id !== key || result.stats.updated !== 1) {
      invalidReviewRecord()
    }
  }
}

function workAccess(scope: CloudbaseMediaScope, read: ReadWork, stage: (id: string, row: Document) => void): WorkAccess {
  function stageWork({ id, ...work }: ImageReviewWork) {
    const row = { ...work, ...reviewScopeFields(scope), _id: id }
    readWork(row, scope)
    stage(id, row)
  }

  return {
    async getWork(id) {
      return readWork(await read(digest(id)), scope)
    },
    async insertWork(work) {
      if (await read(digest(work.id))) {
        throw new CommunityError('CONFLICT')
      }
      stageWork(work)
    },
    async putWork(work) {
      const existing = readWork(await read(digest(work.id)), scope)
      if (!existing || existing.entityId !== work.entityId || existing.deadlineAtMs !== work.deadlineAtMs) {
        throw new CommunityError('CONFLICT')
      }
      stageWork(work)
    },
  }
}

function submissionPost(post: PostRecord | null): ImageReviewPost | null {
  if (!post) {
    return null
  }
  const { state, postId, ownerId, revision, imageIds = [], reviewSubmissionDigest, reviewFailure } = post
  if (!isMediaImageIdList(imageIds)) {
    invalidReviewRecord()
  }
  return {
    state,
    postId,
    ownerId,
    revision,
    imageIds,
    ...(reviewSubmissionDigest === undefined ? {} : { reviewSubmissionDigest: digest(reviewSubmissionDigest) }),
    ...(reviewFailure === undefined ? {} : { reviewFailure }),
  }
}

interface SubmissionPorts {
  scope: CloudbaseMediaScope
  media: Pick<MediaTransaction, 'getImage'>
  community: Pick<CommunityTransaction, 'getPost'>
}

export async function withCloudbaseImageReviewSubmissionTransaction<T>(
  raw: CloudbaseImageReviewSubmissionCollections,
  { scope, media, community }: SubmissionPorts,
  work: (transaction: ImageReviewSubmissionTransaction) => Promise<T>,
): Promise<T> {
  const cache = pointCache<'work_items'>((name, id) => getReviewDocument(raw.collection(name).doc(id), id))
  const result = await work({
    ...workAccess(scope, id => cache.get('work_items', id), (id, row) => cache.set('work_items', id, row)),
    getImage: id => media.getImage(id),
    getPost: async id => submissionPost(await community.getPost(id)),
  })
  await cache.flush((_name, id, data, exists) => writeWorkDocument(raw, id, data, exists))
  return result
}

export async function runImageReviewTransaction<T>(
  raw: NodeImageReviewCollections,
  scope: CloudbaseMediaScope,
  work: (transaction: ImageReviewTransaction) => Promise<T>,
): Promise<T> {
  const database = nodeImageReviewCollections(raw)
  const cache = pointCache<'work_items' | 'moderation_traces' | 'moderation_inbox' | 'posts'>(
    (name, id) => getReviewDocument(database.collection(name).doc(id), id),
  )
  const media = cloudbaseMediaTransaction(database, scope)
  const works = workAccess(scope, id => cache.get('work_items', id), (id, row) => cache.set('work_items', id, row))
  const fencedPosts = new Set<string>()
  const getInbox = async (id: string) => readInbox(await cache.get('moderation_inbox', digest(id)), scope)

  async function currentPost(postId: string) {
    const row = await cache.get('posts', id(postId))
    if (!row || (row.appId !== undefined && row.appId !== scope.appId)
      || (row.environmentId !== undefined && row.environmentId !== scope.environmentId)) {
      return null
    }
    return row
  }

  async function requirePost(postId: string, revision: number, ...states: string[]) {
    const post = await currentPost(postId)
    if (!post || post.revision !== revision || typeof post.state !== 'string' || !states.includes(post.state)) {
      throw new CommunityError('CONFLICT')
    }
    return post
  }

  async function updateInbox(id: string, { state, nextRunAtMs }: Pick<ImageReviewInboxEntry, 'state' | 'nextRunAtMs'>) {
    const row = await cache.get('moderation_inbox', digest(id))
    if (!row || !inReviewScope(row, scope, true)) {
      throw new CommunityError('CONFLICT')
    }
    const next = { ...row, state, nextRunAtMs }
    readInbox(next, scope)
    cache.set('moderation_inbox', id, next)
  }

  const result = await work({
    ...works,
    async putWork(work) {
      await works.putWork(work)
      if (work.state === 'done' && !fencedPosts.has(work.postId)) {
        // 两张图可同时完成。即使还不能发布，也要写主帖，让另一个结果事务在新快照中重算整组。
        const post = await requirePost(work.postId, work.revision, 'pending', 'rejected', 'reviewUnavailable')
        const progress = integer(post.reviewProgressVersion ?? 0, 0, Number.MAX_SAFE_INTEGER - 1)
        cache.set('posts', work.postId, { ...post, reviewProgressVersion: progress + 1 })
        fencedPosts.add(work.postId)
      }
    },
    getImage: media.getImage,
    async getPost(postId) {
      const row = await currentPost(postId)
      return row && {
        ...readPost(postId, row),
        ...(row.reviewSubmissionDigest === undefined ? {} : { reviewSubmissionDigest: digest(row.reviewSubmissionDigest) }),
        ...(row.reviewFailure === undefined ? {} : { reviewFailure: readCloudbaseReviewFailure(row.reviewFailure) }),
      }
    },
    async getTrace(id) {
      return readTrace(await cache.get('moderation_traces', digest(id)), scope)
    },
    async putTrace({ id, ...trace }) {
      const row = await cache.get('moderation_traces', digest(id))
      const next = { ...trace, ...reviewScopeFields(scope), _id: id }
      if ((row && !isDeepStrictEqual({ ...row, state: trace.state }, next)) || (!row && trace.state !== 'bound')) {
        throw new CommunityError('CONFLICT')
      }
      readTrace(next, scope)
      cache.set('moderation_traces', id, next)
    },
    getInbox,
    updateInbox,
    async failPost({ postId, revision, state, reviewFailure }) {
      const row = await requirePost(postId, revision, 'pending', 'rejected', 'reviewUnavailable')
      cache.set('posts', postId, { ...row, state, reviewFailure })
    },
    async publishPost({ postId, revision, publishedAtMs, images }) {
      const row = await requirePost(postId, revision, 'pending')
      const post = readCloudbasePost(postId, row)
      const approval = post.reviewTopicApproval
      const selected = publicTopicReferences(post)
      const attachment = post.attachment !== undefined
      if (!isMediaImageIdList(post.imageIds, 1) || !post.reviewSubmissionDigest || !approval
        || images.length !== post.imageIds.length || images.some((image, index) => image.imageId !== post.imageIds?.[index])
        || selected.length !== approval.topics.length
        || selected.some(({ topicId, name }, index) => topicId !== approval.topics[index].topicId || name !== approval.topics[index].name)
        || (attachment && !scoreAttachment(post.attachment))) {
        invalidReviewRecord()
      }
      digest(post.reviewSubmissionDigest)
      integer(publishedAtMs, post.submittedAtMs, Number.MAX_SAFE_INTEGER - 1)
      const published = { ...post, state: 'published' as const, publishedAtMs }
      const publicationImages = await Promise.all(images.map(async ({ traceKey, imageId, contentHash }) => {
        const image = await media.getImage(imageId)
        if (image?.state !== 'bound' || image.ownerId !== post.ownerId || image.binding.postId !== postId
          || image.binding.revision !== revision || image.variants?.full.contentDigest !== contentHash) {
          invalidReviewRecord()
        }
        const objects = await Promise.all(Object.values(image.variants).map(({ key }) => media.getObject(key)))
        if (objects.some(object => object?.kind !== 'derived' || object.cleanupAtMs !== null || object.cleanupPaused || object.deleted)) {
          invalidReviewRecord()
        }
        return { imageId, contentDigest: contentHash, traceKey }
      }))
      for (const { traceKey } of publicationImages) {
        const entry = await getInbox(traceKey)
        if (!entry || entry.state !== 'processed' || entry.conflict) {
          throw new CommunityError('CONFLICT')
        }
        // 已消费收件也需参与写冲突检测，否则发布可能忽略在快照之后提交的 HTTP 冲突。
        const nextRunAtMs = entry.nextRunAtMs === publishedAtMs ? Math.abs(publishedAtMs - 1) : publishedAtMs
        await updateInbox(traceKey, { state: 'processed', nextRunAtMs })
      }
      const topics = await attachPublicTopics(cloudbaseTopicTransaction(database), published, approval)
      const { reviewFailure: _failure, ...retained } = row
      cache.set('posts', postId, {
        ...retained,
        state: 'published',
        publishedAtMs,
        topics,
        reviewPublication: { revision, attachment, images: publicationImages.map(({ imageId, contentDigest }) => ({ imageId, contentDigest })) },
      })
    },
  })

  await cache.flush(async (name, id, data, exists) => {
    if (name === 'work_items') {
      await writeWorkDocument(database, id, data, exists)
      return
    }
    const collection = database.collection(name)
    if (!exists && name === 'moderation_traces') {
      const { _id } = await collection.add({ data })
      if (_id !== id) {
        invalidReviewRecord()
      }
      return
    }
    if (!exists) {
      invalidReviewRecord()
    }
    const document = collection.doc(id)
    const { _id, ...replacement } = data
    const { stats } = name === 'moderation_inbox'
      ? await document.update({ data: { state: data.state, nextRunAtMs: data.nextRunAtMs } })
      : await document.set({ data: replacement })
    if (stats.updated !== 1) {
      invalidReviewRecord()
    }
  })
  return result
}
