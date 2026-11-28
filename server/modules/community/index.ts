import type { ParsedTopicSelection, TopicApproval } from '../community-topics/index.ts'
import type {
  CommunityActor,
  CommunityDependencies,
  CommunityMutation,
  CommunityTransaction,
  CreatedReply,
  MutationReceipt,
  PostDetail,
  PostRecord,
  PostSummary,
  PublishedSubmission,
  ReplyItem,
  ReplyRecord,
  ReviewFailure,
} from './contracts.ts'
import { createHash } from 'node:crypto'
import { attachPublicTopics, parseTopicSelections, prepareTopicSubmission, publicTopicReferences, removePublicTopics, summarizeTopicPost } from '../community-topics/index.ts'
import { CommunityError } from './contracts.ts'
import { badField, categoryField, dayMs, fields, identifier, mutationId, postInput, replyInput, revisionField } from './input.ts'
import { readPage } from './pagination.ts'

export * from './contracts.ts'

type PublishedPost = PostRecord & { state: 'published', publishedAtMs: number }
type MutationOperation = 'community.submitPost' | 'community.createReply' | 'community.deletePost' | 'community.deleteReply'

interface MutationRequest {
  key: string
  payloadDigest: string
}

function hash(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function communityDraftPostId(userId: string, draftId: string): string {
  return hash('community.post', userId, draftId)
}

function authenticate(actor: CommunityActor | undefined): CommunityActor {
  if (!actor) {
    throw new CommunityError('AUTH_REQUIRED')
  }
  return actor
}

function isPublished(post: PostRecord | null): post is PublishedPost {
  return post?.state === 'published' && Number.isSafeInteger(post.publishedAtMs)
}

function publicPost(post: PostRecord | null): PublishedPost {
  if (!isPublished(post)) {
    throw new CommunityError('NOT_FOUND')
  }
  return post
}

function requireTextPost(post: PostRecord) {
  if (post.imageIds?.length || post.attachment !== undefined) {
    badField('postId', 'unsupported')
  }
}

function ownContent<T extends { ownerId: string }>(record: T | null, actor: CommunityActor): T {
  if (record?.ownerId !== actor.userId) {
    throw new CommunityError('NOT_FOUND')
  }
  return record
}

function ownership(ownerId: string, actor?: CommunityActor): { mine?: true } {
  return actor?.userId === ownerId ? { mine: true } : {}
}

function summarize(post: PublishedPost, actor?: CommunityActor): PostSummary {
  requireTextPost(post)
  return { ...summarizeTopicPost(post, actor), imageCount: 0 }
}

function projectReply(reply: ReplyRecord, actor?: CommunityActor): ReplyItem {
  return {
    replyId: reply.replyId,
    nickname: reply.nickname,
    body: reply.body,
    publishedAtMs: reply.publishedAtMs,
    ...ownership(reply.ownerId, actor),
  }
}

function submission(post: PostRecord, selections: readonly ParsedTopicSelection[], topicSubmissionDigest: string | undefined): PublishedSubmission {
  if (post.state === 'rejected' || post.state === 'reviewUnavailable') {
    const code = post.state === 'rejected' ? 'CONTENT_REJECTED' : 'REVIEW_UNAVAILABLE'
    const issues = post.reviewFailure?.issues.flatMap((issue) => {
      if (issue.field !== 'topics' || issue.index === undefined) {
        return [issue]
      }
      const selection = post.topicSubmissionDigest === topicSubmissionDigest ? selections[issue.index] : undefined
      return selection ? [{ ...issue, index: selection.index }] : []
    })
    throw new CommunityError(code, issues)
  }
  const published = publicPost(post)
  return {
    postId: published.postId,
    revision: published.revision,
    state: 'published',
    submittedAtMs: published.submittedAtMs,
    publishedAtMs: published.publishedAtMs,
  }
}

async function storage<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch (error) {
    if (error instanceof CommunityError) {
      throw error
    }
    throw new CommunityError('UNAVAILABLE')
  }
}

function mutationRequest(actor: CommunityActor, op: MutationOperation, mutation: CommunityMutation, input: object, now: number): MutationRequest {
  const requestId = mutationId(mutation, now)
  return {
    key: hash('community.mutation', actor.userId, op, requestId),
    payloadDigest: hash('community.payload', mutation.startedAtMs, input),
  }
}

async function receiptFor(tx: CommunityTransaction, request: MutationRequest) {
  const receipt = await tx.getReceipt(request.key)
  if (receipt && receipt.payloadDigest !== request.payloadDigest) {
    throw new CommunityError('CONFLICT')
  }
  return receipt?.result
}

function remember(tx: CommunityTransaction, request: MutationRequest, now: number, result: MutationReceipt['result']) {
  return tx.putReceipt(request.key, { payloadDigest: request.payloadDigest, result, purgeAtMs: now + 30 * dayMs })
}

function requireTopicTransaction(tx: CommunityTransaction) {
  if (!tx.topics) {
    throw new CommunityError('UNAVAILABLE')
  }
  return tx.topics
}

type ReviewField = Parameters<CommunityDependencies['reviewText']>[1]

async function review(dependencies: CommunityDependencies, actor: CommunityActor, checks: readonly ReviewField[]): Promise<ReviewFailure | null> {
  const outcomes = await Promise.all(checks.map(async (check) => {
    try {
      return await dependencies.reviewText(actor, check)
    }
    catch {
      return 'unavailable'
    }
  }))
  const rejected = outcomes.includes('rejected')
  const issues = checks.flatMap(({ kind }, index) => {
    const outcome = outcomes[index]
    if (rejected ? outcome !== 'rejected' : outcome === 'pass') {
      return []
    }
    return [{ field: kind === 'postTitle' ? 'title' : 'body', reason: rejected ? 'rejected' : 'unavailable' }]
  })
  if (issues.length === 0) {
    return null
  }
  return { code: rejected ? 'CONTENT_REJECTED' : 'REVIEW_UNAVAILABLE', issues }
}

export function createCommunityService(dependencies: CommunityDependencies) {
  const { store, topics, now, runTransaction, cursorSigningKey } = dependencies
  const transact = <T>(work: (tx: CommunityTransaction) => Promise<T>) => storage(() => runTransaction(work))

  async function list(input: unknown, actor?: CommunityActor) {
    const value = fields(input, ['category', 'cursor', 'limit'])
    const category = Object.hasOwn(value, 'category') ? categoryField(value.category) : undefined
    const filters = category === undefined ? {} : { category }
    return storage(() => readPage(
      cursorSigningKey,
      { op: 'community.list', filters },
      actor,
      now(),
      value,
      window => store.scanPosts({ ...window, ...filters }),
      async ([time, postId]) => {
        const post = await store.getPost(postId)
        if (!isPublished(post) || post.publishedAtMs !== time || (category !== undefined && post.category !== category)) {
          return null
        }
        return summarize(post, actor)
      },
    ))
  }

  async function post(input: unknown, actor?: CommunityActor): Promise<PostDetail> {
    const postId = identifier(fields(input, ['postId']).postId, 'postId')
    const published = publicPost(await storage(() => store.getPost(postId)))
    return {
      ...summarize(published, actor),
      body: published.body,
      topics: publicTopicReferences(published),
      imageIds: [],
      revision: published.revision,
    }
  }

  async function replies(input: unknown, actor?: CommunityActor) {
    const value = fields(input, ['postId', 'cursor', 'limit'])
    const postId = identifier(value.postId, 'postId')
    return storage(async () => {
      requireTextPost(publicPost(await store.getPost(postId)))
      const page = await readPage(
        cursorSigningKey,
        { op: 'community.replies', filters: { postId } },
        actor,
        now(),
        value,
        window => store.scanReplies({ ...window, postId }),
        async ([time, replyId]) => {
          const reply = await store.getReply(replyId)
          return reply?.state === 'published' && reply.postId === postId && reply.publishedAtMs === time ? projectReply(reply, actor) : null
        },
      )
      publicPost(await store.getPost(postId))
      return page
    })
  }

  async function submitPost(input: unknown, viewer: CommunityActor | undefined, mutation: CommunityMutation) {
    const actor = authenticate(viewer)
    const { draft, topics: submittedTopics } = postInput(input)
    const selections = parseTopicSelections(submittedTopics === undefined ? [] : submittedTopics)
    if (selections.length && !topics) {
      badField('topics', 'unsupported')
    }
    const draftTopics = selections.map(selection => selection.kind === 'reference' ? { topicId: selection.topicId } : { name: selection.name })
    const topicSubmissionDigest = draftTopics.length ? hash('community.submittedTopics', draftTopics) : undefined
    const submittedAtMs = now()
    // 空话题提交保留既有摘要的字段顺序，以便部署前的回执仍能重放。
    const payload = topicSubmissionDigest === undefined ? draft : { ...draft, topics: draftTopics }
    const request = mutationRequest(actor, 'community.submitPost', mutation, payload, submittedAtMs)
    const postId = communityDraftPostId(actor.userId, draft.draftId)
    const revision = 'expectedRevision' in draft ? draft.expectedRevision + 1 : 1

    async function findSubmission(tx: CommunityTransaction) {
      const receipt = await receiptFor(tx, request)
      if ('postId' in draft && draft.postId !== postId) {
        throw new CommunityError('NOT_FOUND')
      }
      const current = await tx.getPost(postId)
      if (receipt) {
        return ownContent(current, actor)
      }
      if ('postId' in draft) {
        const previous = ownContent(current, actor)
        if (previous.state === 'deleted' || previous.state === 'takenDown') {
          throw new CommunityError('NOT_FOUND')
        }
        if (previous.revision !== draft.expectedRevision || (previous.state !== 'rejected' && previous.state !== 'reviewUnavailable')) {
          throw new CommunityError('CONFLICT')
        }
        requireTextPost(previous)
        return null
      }
      if (current) {
        ownContent(current, actor)
        if (current.state === 'deleted' || current.state === 'takenDown') {
          throw new CommunityError('NOT_FOUND')
        }
        requireTextPost(current)
        if (current.category !== draft.category || current.title !== draft.title || current.body !== draft.body
          || current.topicSubmissionDigest !== topicSubmissionDigest
          || (current.topicSubmissionDigest === undefined && current.topics?.length)) {
          throw new CommunityError('CONFLICT')
        }
        await remember(tx, request, now(), { targetId: postId })
      }
      return current
    }

    const previous = await transact(findSubmission)
    if (previous) {
      return submission(previous, selections, topicSubmissionDigest)
    }
    if (!Number.isSafeInteger(revision)) {
      throw new CommunityError('CONFLICT')
    }
    let approval: TopicApproval | undefined
    let failure: ReviewFailure | null = null
    if (topics && selections.length) {
      try {
        approval = await prepareTopicSubmission(topics, actor, { postId, ownerId: actor.userId, revision }, selections)
      }
      catch (error) {
        if (!(error instanceof CommunityError) || (error.code !== 'CONTENT_REJECTED' && error.code !== 'REVIEW_UNAVAILABLE')) {
          throw error
        }
        // 草稿与回执按去重后的顺序保存。重放时再映射到重发请求的原始位置。
        failure = {
          code: error.code,
          issues: (error.issues ?? []).map(issue => ({ ...issue, index: selections.findIndex(selection => selection.index === issue.index) })),
        }
      }
    }
    if (!failure) {
      failure = await review(dependencies, actor, [
        { kind: 'postTitle', text: draft.title },
        { kind: 'postBody', text: draft.body },
      ])
    }

    // 审核期间草稿可能已被另一调用写入或删除，最终提交必须重读同一组键。
    const recorded = await transact(async (tx) => {
      const existing = await findSubmission(tx)
      if (existing) {
        return existing
      }
      const decidedAtMs = now()
      const version = {
        postId,
        ownerId: actor.userId,
        nickname: actor.nickname,
        category: draft.category,
        title: draft.title,
        body: draft.body,
        submittedAtMs,
        revision,
        replyCount: 0,
        ...(topicSubmissionDigest === undefined ? {} : { topicSubmissionDigest }),
      }
      const published = { ...version, state: 'published' as const, publishedAtMs: decidedAtMs }
      const created: PostRecord = failure
        ? {
            ...version,
            state: failure.code === 'CONTENT_REJECTED' ? 'rejected' : 'reviewUnavailable',
            reviewFailure: failure,
            ...(draftTopics.length ? { topics: draftTopics } : {}),
          }
        : approval ? { ...published, topics: await attachPublicTopics(requireTopicTransaction(tx), published, approval) } : published
      await tx.putPost(created)
      await remember(tx, request, decidedAtMs, { targetId: postId })
      return created
    })
    return submission(recorded, selections, topicSubmissionDigest)
  }

  async function createReply(input: unknown, viewer: CommunityActor | undefined, mutation: CommunityMutation): Promise<CreatedReply> {
    const actor = authenticate(viewer)
    const draft = replyInput(input)
    const request = mutationRequest(actor, 'community.createReply', mutation, draft, now())
    const replyId = hash('community.reply', request.key)

    async function replyContext(tx: CommunityTransaction) {
      const receipt = await receiptFor(tx, request)
      const parent = publicPost(await tx.getPost(draft.postId))
      requireTextPost(parent)
      if (receipt && 'targetId' in receipt) {
        const reply = ownContent(await tx.getReply(receipt.targetId), actor)
        if (reply.state !== 'published') {
          throw new CommunityError('NOT_FOUND')
        }
        return { parent, result: { reply: projectReply(reply, actor), replyCount: parent.replyCount } }
      }
      if (receipt?.reviewFailure.code === 'CONTENT_REJECTED') {
        throw new CommunityError(receipt.reviewFailure.code, receipt.reviewFailure.issues)
      }
      return { parent }
    }

    const previous = await transact(replyContext)
    if (previous.result) {
      return previous.result
    }
    const failure = await review(dependencies, actor, [{ kind: 'replyBody', text: draft.body }])

    const result = await transact<CreatedReply | { failure: ReviewFailure }>(async (tx) => {
      const { parent, result } = await replyContext(tx)
      if (result) {
        return result
      }
      const decidedAtMs = now()
      if (failure) {
        await remember(tx, request, decidedAtMs, { reviewFailure: failure })
        return { failure }
      }
      const reply: ReplyRecord = {
        replyId,
        postId: parent.postId,
        ownerId: actor.userId,
        nickname: actor.nickname,
        body: draft.body,
        publishedAtMs: decidedAtMs,
        state: 'published',
      }
      const replyCount = parent.replyCount + 1
      await tx.putReply(reply)
      await tx.putPost({ ...parent, replyCount })
      await remember(tx, request, decidedAtMs, { targetId: replyId })
      return { reply: projectReply(reply, actor), replyCount }
    })
    if ('failure' in result) {
      throw new CommunityError(result.failure.code, result.failure.issues)
    }
    return result
  }

  async function deletePost(input: unknown, viewer: CommunityActor | undefined, mutation: CommunityMutation) {
    const actor = authenticate(viewer)
    const value = fields(input, ['postId', 'expectedRevision'])
    const postId = identifier(value.postId, 'postId')
    const expectedRevision = revisionField(value.expectedRevision)
    const request = mutationRequest(actor, 'community.deletePost', mutation, { postId, expectedRevision }, now())

    return transact(async (tx) => {
      if (!await receiptFor(tx, request)) {
        const target = ownContent(await tx.getPost(postId), actor)
        if (target.state === 'deleted') {
          throw new CommunityError('NOT_FOUND')
        }
        if (target.revision !== expectedRevision) {
          throw new CommunityError('CONFLICT')
        }
        requireTextPost(target)
        const deletedAtMs = now()
        if (isPublished(target) && target.topics?.length) {
          await removePublicTopics(requireTopicTransaction(tx), target)
        }
        await tx.putPost({ ...target, state: 'deleted', revision: target.revision + 1, replyCount: 0, deletedAtMs })
        await remember(tx, request, deletedAtMs, { targetId: postId })
      }
      return { removed: true as const }
    })
  }

  async function deleteReply(input: unknown, viewer: CommunityActor | undefined, mutation: CommunityMutation) {
    const actor = authenticate(viewer)
    const replyId = identifier(fields(input, ['replyId']).replyId, 'replyId')
    const request = mutationRequest(actor, 'community.deleteReply', mutation, { replyId }, now())

    return transact(async (tx) => {
      if (!await receiptFor(tx, request)) {
        const target = ownContent(await tx.getReply(replyId), actor)
        const deletedAtMs = now()
        if (target.state !== 'deleted') {
          const parent = await tx.getPost(target.postId)
          if (target.state === 'published' && isPublished(parent)) {
            if (parent.replyCount < 1) {
              throw new CommunityError('UNAVAILABLE')
            }
            await tx.putPost({ ...parent, replyCount: parent.replyCount - 1 })
          }
          await tx.putReply({ ...target, state: 'deleted', deletedAtMs })
        }
        await remember(tx, request, deletedAtMs, { targetId: replyId })
      }
      return { removed: true as const }
    })
  }

  return { list, post, replies, submitPost, createReply, deletePost, deleteReply }
}
