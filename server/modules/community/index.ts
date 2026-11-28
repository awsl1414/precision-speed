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
  PostSubmission,
  PostSummary,
  ReplyItem,
  ReplyRecord,
  ReviewFailure,
} from './contracts.ts'
import { createHash } from 'node:crypto'
import { isMediaImageIdList } from '../community-media/index.ts'
import { attachPublicTopics, parseTopicSelections, prepareTopicSubmission, publicTopicReferences, removePublicTopics, summarizeTopicPost } from '../community-topics/index.ts'
import { parseScoreReport, projectScore, scoreReportDigest } from '../ranking/score.ts'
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

function reportDigestFor(input: unknown): string {
  const report = parseScoreReport(input)
  if (!report.ok) {
    throw new CommunityError('INVALID_SCORE', report.issue ? [report.issue] : undefined)
  }
  return scoreReportDigest(report.data)
}

function topicSubmissions(selections: readonly ParsedTopicSelection[]) {
  return selections.map(selection => selection.kind === 'reference' ? { topicId: selection.topicId } : { name: selection.name })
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

function summarize(post: PublishedPost, imageIds: readonly string[], actor?: CommunityActor): PostSummary {
  return summarizeTopicPost({ ...post, imageIds }, actor)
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

function submission(post: PostRecord, selections: readonly ParsedTopicSelection[], topicSubmissionDigest: string | undefined): PostSubmission {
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
  const { postId, revision, submittedAtMs } = post
  return post.state === 'pending'
    ? { postId, revision, submittedAtMs, state: 'pending' }
    : { postId, revision, submittedAtMs, state: 'published', publishedAtMs: publicPost(post).publishedAtMs }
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
  const { store, topics, now, runTransaction, cursorSigningKey, imagesEnabled = false, validateScoreAttachment, readPublishedContent } = dependencies
  const transact = <T>(work: (tx: CommunityTransaction) => Promise<T>) => storage(() => runTransaction(work))

  async function publishedContent(post: PublishedPost) {
    if (readPublishedContent) {
      return readPublishedContent(post)
    }
    requireTextPost(post)
    return { imageIds: [], attachment: undefined }
  }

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
        const content = await publishedContent(post)
        return content && summarize(post, content.imageIds, actor)
      },
    ))
  }

  async function post(input: unknown, actor?: CommunityActor): Promise<PostDetail> {
    const postId = identifier(fields(input, ['postId']).postId, 'postId')
    return storage(async () => {
      const published = publicPost(await store.getPost(postId))
      const content = await publishedContent(published)
      if (!content) {
        throw new CommunityError('NOT_FOUND')
      }
      return {
        ...summarize(published, content.imageIds, actor),
        body: published.body,
        topics: publicTopicReferences(published),
        imageIds: content.imageIds,
        revision: published.revision,
        ...(content.attachment ? { attachment: content.attachment } : {}),
      }
    })
  }

  async function replies(input: unknown, actor?: CommunityActor) {
    const value = fields(input, ['postId', 'cursor', 'limit'])
    const postId = identifier(value.postId, 'postId')
    return storage(async () => {
      publicPost(await store.getPost(postId))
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
    const parsed = postInput(input, imagesEnabled)
    const { draft, imageIds, topics: submittedTopics, reuseConfirmedAttachment, retryUnchanged } = parsed
    let reportDigest: string | undefined
    if (Object.hasOwn(parsed, 'scoreReport')) {
      if (!validateScoreAttachment) {
        badField('scoreReport', 'unsupported')
      }
      reportDigest = reportDigestFor(parsed.scoreReport)
    }
    const selections = parseTopicSelections(submittedTopics === undefined ? [] : submittedTopics)
    if (selections.length && !topics) {
      badField('topics', 'unsupported')
    }
    const draftTopics = topicSubmissions(selections)
    const topicSubmissionDigest = draftTopics.length ? hash('community.submittedTopics', draftTopics) : undefined
    const submittedAtMs = now()
    // 按原顺序保留空图和无附件提交的摘要，部署前生成的回执仍可重放。
    const payload = {
      ...draft,
      ...(topicSubmissionDigest === undefined ? {} : { topics: draftTopics }),
      ...(imageIds.length ? { imageIds } : {}),
      ...(reportDigest === undefined ? {} : { reportDigest }),
      ...(reuseConfirmedAttachment ? { reuseConfirmedAttachment } : {}),
      ...(retryUnchanged ? { retryUnchanged } : {}),
    }
    const request = mutationRequest(actor, 'community.submitPost', mutation, payload, submittedAtMs)
    const postId = communityDraftPostId(actor.userId, draft.draftId)
    const revision = 'expectedRevision' in draft ? draft.expectedRevision + 1 : 1
    const contentDigest = (digest: string | undefined, canonicalTopics = draftTopics) =>
      hash('community.richSubmission.v1', draft.category, draft.title, draft.body, imageIds, canonicalTopics, digest ?? null)

    async function findSubmission(tx: CommunityTransaction): Promise<{ replay: boolean, current: PostRecord | null }> {
      const receipt = await receiptFor(tx, request)
      if ('postId' in draft && draft.postId !== postId) {
        throw new CommunityError('NOT_FOUND')
      }
      const current = await tx.getPost(postId)
      if (receipt) {
        return { replay: true, current: ownContent(current, actor) }
      }
      if ('postId' in draft) {
        const previous = ownContent(current, actor)
        if (previous.state === 'deleted' || previous.state === 'takenDown') {
          throw new CommunityError('NOT_FOUND')
        }
        if (previous.revision !== draft.expectedRevision || (previous.state !== 'rejected' && previous.state !== 'reviewUnavailable')) {
          throw new CommunityError('CONFLICT')
        }
        if (reportDigest && previous.confirmedScoreDigest && previous.confirmedScoreDigest !== reportDigest) {
          throw new CommunityError('INVALID_SCORE', [{ field: 'scoreReport', reason: 'round_conflict' }])
        }
        if (reuseConfirmedAttachment && (!previous.confirmedScoreDigest || !previous.attachment)) {
          throw new CommunityError('CONFLICT')
        }
        if (retryUnchanged) {
          const previousIds = previous.imageIds ?? []
          if (previous.state !== 'reviewUnavailable' || previous.category !== draft.category
            || previous.title !== draft.title || previous.body !== draft.body
            || previousIds.length !== imageIds.length || imageIds.some((id, index) => id !== previousIds[index])) {
            throw new CommunityError('CONFLICT')
          }
        }
        else if (previous.state === 'reviewUnavailable' && previous.reviewSubmissionDigest !== undefined
          && previous.reviewSubmissionDigest !== contentDigest(reuseConfirmedAttachment ? previous.confirmedScoreDigest : reportDigest)) {
          throw new CommunityError('CONFLICT')
        }
        return { replay: false, current: previous }
      }
      if (current) {
        ownContent(current, actor)
        if (current.state === 'deleted' || current.state === 'takenDown') {
          throw new CommunityError('NOT_FOUND')
        }
        const matching = current.reviewSubmissionDigest !== undefined
          ? current.reviewSubmissionDigest === contentDigest(reportDigest)
          : !imageIds.length && reportDigest === undefined && !current.imageIds?.length && current.attachment === undefined
            && current.category === draft.category && current.title === draft.title && current.body === draft.body
            && current.topicSubmissionDigest === topicSubmissionDigest
            && (current.topicSubmissionDigest !== undefined || !current.topics?.length)
        if (!matching) {
          throw new CommunityError('CONFLICT')
        }
        await remember(tx, request, now(), { targetId: postId })
      }
      return { replay: current !== null, current }
    }

    const previous = await transact(findSubmission)
    if (previous.replay && previous.current) {
      return submission(previous.current, selections, topicSubmissionDigest)
    }
    if (!Number.isSafeInteger(revision)) {
      throw new CommunityError('CONFLICT')
    }
    const previousApproval = retryUnchanged ? previous.current?.reviewTopicApproval : undefined
    if (previousApproval && (!imageIds.length || !previous.current?.reviewSubmissionDigest
      || previousApproval.post.postId !== postId || previousApproval.post.ownerId !== actor.userId
      || previousApproval.post.revision !== revision - 1)) {
      throw new CommunityError('CONFLICT')
    }
    const retrySelections = retryUnchanged && !previousApproval ? parseTopicSelections(previous.current?.topics ?? []) : selections
    if (retrySelections.length && !topics) {
      badField('topics', 'unsupported')
    }
    const canonicalTopics = topicSubmissions(retrySelections)
    const currentScoreReport = retryUnchanged ? previous.current?.retryScoreReport : parsed.scoreReport
    const currentReportDigest = retryUnchanged && currentScoreReport !== undefined ? reportDigestFor(currentScoreReport) : reportDigest
    const reuseAttachment = reuseConfirmedAttachment || (retryUnchanged && !!previous.current?.attachment)
    const attachmentDigest = currentReportDigest ?? (reuseAttachment ? previous.current?.confirmedScoreDigest : undefined)
    const confirmedAttachment = attachmentDigest !== undefined && attachmentDigest === previous.current?.confirmedScoreDigest
      ? previous.current?.attachment
      : undefined
    const submissionDigest = (previousApproval && previous.current?.reviewSubmissionDigest) || contentDigest(attachmentDigest, canonicalTopics)
    if (retryUnchanged && previous.current?.reviewSubmissionDigest && previous.current.reviewSubmissionDigest !== submissionDigest) {
      throw new CommunityError('CONFLICT')
    }
    const confirmedTopicDigest = retryUnchanged ? previous.current?.topicSubmissionDigest : topicSubmissionDigest
    if (currentReportDigest !== undefined && !validateScoreAttachment) {
      badField('scoreReport', 'unsupported')
    }
    const score = currentReportDigest !== undefined && confirmedAttachment === undefined
      ? validateScoreAttachment?.(currentScoreReport, submittedAtMs)
      : undefined
    const topicVersion = { postId, ownerId: actor.userId, revision }
    let approval: TopicApproval | undefined = previousApproval && { ...previousApproval, post: topicVersion }
    let failure: ReviewFailure | null = null
    if (topics && retrySelections.length) {
      try {
        approval = await prepareTopicSubmission(topics, actor, topicVersion, retrySelections)
      }
      catch (error) {
        if (!(error instanceof CommunityError) || (error.code !== 'CONTENT_REJECTED' && error.code !== 'REVIEW_UNAVAILABLE')) {
          throw error
        }
        // 草稿与回执按去重后的顺序保存。重放时再映射到重发请求的原始位置。
        failure = {
          code: error.code,
          issues: (error.issues ?? []).map(issue => ({ ...issue, index: retrySelections.findIndex(selection => selection.index === issue.index) })),
        }
      }
    }
    if (!failure && !previousApproval) {
      failure = await review(dependencies, actor, [
        { kind: 'postTitle', text: draft.title },
        { kind: 'postBody', text: draft.body },
      ])
    }

    // 审核期间草稿可能已被另一调用写入或删除，最终提交必须重读同一组键。
    const recorded = await transact(async (tx) => {
      const { replay, current } = await findSubmission(tx)
      if (replay && current) {
        return current
      }
      const decidedAtMs = now()
      const previousIds = current?.imageIds ?? []
      if (imageIds.length || previousIds.length) {
        if (!tx.images || !isMediaImageIdList(previousIds)) {
          throw new CommunityError('UNAVAILABLE')
        }
        const expectedRevision = revision - 1
        await tx.images.bind({ ownerId: actor.userId, draftId: draft.draftId, postId, expectedRevision, imageIds })
        if (imageIds.length && !failure) {
          const mode = current?.state === 'reviewUnavailable' ? 'retryUnchanged' : current ? 'revise' : 'submit'
          await tx.images.stage({ mode, ownerId: actor.userId, postId, expectedRevision, imageIds, submittedAtMs, submissionDigest })
        }
        else if (current && previousIds.length) {
          await tx.images.cancel({ postId, revision: current.revision, imageIds: previousIds }, decidedAtMs)
        }
      }
      let attachment = confirmedAttachment
      let confirmedScoreDigest = current?.confirmedScoreDigest
      if (score && !failure) {
        if (!tx.confirmScoreAttachment) {
          throw new CommunityError('UNAVAILABLE')
        }
        await tx.confirmScoreAttachment(score, actor.userId, submittedAtMs, confirmedScoreDigest === undefined)
        attachment = { ...projectScore(score.report), nodeLabel: score.nodeLabel, source: 'userShared' }
        confirmedScoreDigest = currentReportDigest
      }
      const version = {
        postId,
        ownerId: actor.userId,
        draftId: draft.draftId,
        nickname: actor.nickname,
        category: draft.category,
        title: draft.title,
        body: draft.body,
        submittedAtMs,
        revision,
        replyCount: 0,
        ...(confirmedTopicDigest === undefined ? {} : { topicSubmissionDigest: confirmedTopicDigest }),
        ...(imageIds.length || attachmentDigest !== undefined ? { reviewSubmissionDigest: submissionDigest } : {}),
        ...(imageIds.length ? { imageIds } : {}),
        ...(confirmedScoreDigest === undefined ? {} : { confirmedScoreDigest }),
        ...(attachment === undefined ? {} : { attachment }),
      }
      const published = {
        ...version,
        state: 'published' as const,
        publishedAtMs: decidedAtMs,
        ...(attachment === undefined ? {} : { reviewPublication: { revision, images: [], attachment: true } }),
      }
      const reviewTopicApproval = approval ?? { post: topicVersion, topics: [] }
      const created: PostRecord = failure
        ? {
            ...version,
            state: failure.code === 'CONTENT_REJECTED' ? 'rejected' : 'reviewUnavailable',
            reviewFailure: failure,
            ...(canonicalTopics.length ? { topics: canonicalTopics } : {}),
            ...(failure.code === 'REVIEW_UNAVAILABLE' && score ? { retryScoreReport: score.report } : {}),
          }
        : imageIds.length
          ? { ...version, state: 'pending', reviewTopicApproval, topics: publicTopicReferences({ topics: reviewTopicApproval.topics }) }
          : approval ? { ...published, topics: await attachPublicTopics(requireTopicTransaction(tx), published, approval) } : published
      await tx.putPost(created)
      await remember(tx, request, decidedAtMs, { targetId: postId })
      return created
    })
    return submission(recorded, retrySelections, confirmedTopicDigest)
  }

  async function createReply(input: unknown, viewer: CommunityActor | undefined, mutation: CommunityMutation): Promise<CreatedReply> {
    const actor = authenticate(viewer)
    const draft = replyInput(input)
    const request = mutationRequest(actor, 'community.createReply', mutation, draft, now())
    const replyId = hash('community.reply', request.key)

    async function replyContext(tx: CommunityTransaction) {
      const receipt = await receiptFor(tx, request)
      const parent = publicPost(await tx.getPost(draft.postId))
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
    const value = fields(input, ['postId', 'expectedRevision', 'unpublishedOnly'])
    const postId = identifier(value.postId, 'postId')
    const expectedRevision = revisionField(value.expectedRevision)
    if (Object.hasOwn(value, 'unpublishedOnly') && value.unpublishedOnly !== true) {
      badField('unpublishedOnly')
    }
    const unpublishedOnly = value.unpublishedOnly === true
    const request = mutationRequest(actor, 'community.deletePost', mutation, { postId, expectedRevision, ...(unpublishedOnly ? { unpublishedOnly } : {}) }, now())

    return transact(async (tx) => {
      if (!await receiptFor(tx, request)) {
        const target = ownContent(await tx.getPost(postId), actor)
        if (target.state === 'deleted') {
          throw new CommunityError('NOT_FOUND')
        }
        if (target.revision !== expectedRevision || (unpublishedOnly && target.state !== 'pending'
          && target.state !== 'rejected' && target.state !== 'reviewUnavailable')) {
          throw new CommunityError('CONFLICT')
        }
        if (!tx.images && !readPublishedContent) {
          requireTextPost(target)
        }
        // 下架已撤销普通读图权限，保留该版本可让原案件和清理任务继续定位净化证据。
        const revision = target.state === 'takenDown' && target.imageIds?.length ? target.revision : target.revision + 1
        if (!Number.isSafeInteger(revision)) {
          throw new CommunityError('CONFLICT')
        }
        if (target.imageIds?.length && isMediaImageIdList(target.imageIds)) {
          if (!tx.images) {
            throw new CommunityError('UNAVAILABLE')
          }
          await tx.images.cancel({ postId, revision: target.revision, imageIds: target.imageIds }, now())
        }
        const deletedAtMs = now()
        if (isPublished(target) && target.topics?.length) {
          await removePublicTopics(requireTopicTransaction(tx), target)
        }
        const { retryScoreReport: _retryScoreReport, ...deleted } = target
        await tx.putPost({ ...deleted, state: 'deleted', revision, replyCount: 0, deletedAtMs })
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
