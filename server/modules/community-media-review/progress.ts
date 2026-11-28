import type { ImageReviewDiagnostic, ImageReviewInboxEntry, ImageReviewPost, ImageReviewTarget, ImageReviewTrace, ImageReviewTransaction, ImageReviewWork } from './ports.ts'
import { belongsToReview, cancelledWork, imageReviewTraceKey, imageReviewWorkId, isDigest, reviewDeadlineMs, reviewRetentionMs, workIdentity } from './submission.ts'

type Finished = Extract<ImageReviewWork, { state: 'done' }>

export async function currentPost(tx: ImageReviewTransaction, target: ImageReviewTarget): Promise<ImageReviewPost | null> {
  const post = await tx.getPost(target.postId)
  return post && post.postId === target.postId && post.revision === target.revision && post.imageIds.includes(target.imageId)
    && (post.state === 'pending' || post.state === 'rejected' || post.state === 'reviewUnavailable')
    ? post
    : null
}

export async function currentImage(tx: ImageReviewTransaction, post: ImageReviewPost, target: ImageReviewTarget) {
  const image = await tx.getImage(target.imageId)
  return belongsToReview(image, target, post.ownerId) ? image : null
}

export async function currentFullImage(tx: ImageReviewTransaction, post: ImageReviewPost, target: ImageReviewTarget) {
  const full = (await currentImage(tx, post, target))?.variants?.full
  return full && isDigest(full.contentDigest) ? full : null
}

function matchesTrace(work: ImageReviewWork, trace: ImageReviewTrace, proof: NonNullable<Finished['proof']>): boolean {
  return work.attempt === trace.attempt && work.postId === trace.postId && work.revision === trace.revision
    && work.imageId === trace.imageId && proof.traceKey === trace.id && proof.contentHash === trace.contentHash
}

function inboxOutcome(appId: string, work: ImageReviewWork, trace: ImageReviewTrace, inbox: ImageReviewInboxEntry): Finished['outcome'] {
  const { version, errorCode, suggest } = inbox.result
  if (inbox.id !== trace.id || inbox.appId !== appId || imageReviewTraceKey(inbox.appId, inbox.traceId) !== inbox.id
    || inbox.state === 'conflict' || inbox.conflict || trace.state !== 'bound'
    || inbox.receivedAtMs < trace.requestedAtMs || inbox.receivedAtMs >= work.deadlineAtMs
    || version !== 2 || errorCode !== 0) {
    return 'unavailable'
  }
  if (suggest === 'pass') {
    return 'passed'
  }
  return suggest === 'review' || suggest === 'risky' ? 'rejected' : 'unavailable'
}

function finishedWork(work: ImageReviewWork, outcome: Finished['outcome'], nowMs: number, proof?: Finished['proof']): Finished {
  return { ...workIdentity(work), state: 'done', outcome, purgeAtMs: nowMs + reviewRetentionMs, ...(proof ? { proof } : {}) }
}

async function verifiedPass(tx: ImageReviewTransaction, appId: string, post: ImageReviewPost, work: Finished) {
  const { proof } = work
  if (!proof) {
    return null
  }
  const trace = await tx.getTrace(proof.traceKey)
  const inbox = await tx.getInbox(proof.traceKey)
  return trace && inbox && matchesTrace(work, trace, proof) && inbox.state === 'processed'
    && inboxOutcome(appId, work, trace, inbox) === 'passed'
    && (await currentFullImage(tx, post, work))?.contentDigest === proof.contentHash
    ? { imageId: work.imageId, ...proof }
    : null
}

async function syncPost(tx: ImageReviewTransaction, appId: string, post: ImageReviewPost, nowMs: number): Promise<void> {
  const works = await Promise.all(post.imageIds.map(imageId => tx.getWork(imageReviewWorkId({ postId: post.postId, revision: post.revision, imageId }))))
  if (post.state === 'pending' && works.length > 0 && works.every((work): work is Finished => work?.state === 'done' && work.outcome === 'passed')) {
    const passes = await Promise.all(works.map(work => verifiedPass(tx, appId, post, work)))
    if (passes.every(pass => pass !== null)) {
      await tx.publishPost({ postId: post.postId, revision: post.revision, publishedAtMs: nowMs, images: passes })
      return
    }
    for (const [index, work] of works.entries()) {
      if (!passes[index]) {
        const failed = finishedWork(work, 'unavailable', nowMs, work.proof)
        await tx.putWork(failed)
        works[index] = failed
      }
    }
  }

  const problems = works.flatMap((work, index) => work?.state === 'done' && work.outcome !== 'passed'
    ? [{ field: 'imageIds', index, reason: work.outcome }]
    : [])
  if (problems.length === 0) {
    return
  }
  const rejected = problems.filter(issue => issue.reason !== 'unavailable')
  await tx.failPost({
    postId: post.postId,
    revision: post.revision,
    state: rejected.length ? 'rejected' : 'reviewUnavailable',
    reviewFailure: rejected.length
      ? { code: 'CONTENT_REJECTED', issues: rejected }
      : { code: 'REVIEW_UNAVAILABLE', issues: problems },
  })
  for (const work of works) {
    if (work?.state === 'pending' || work?.state === 'processing') {
      await tx.putWork(cancelledWork(work, nowMs))
    }
  }
}

export async function finishWork(
  tx: ImageReviewTransaction,
  appId: string,
  post: ImageReviewPost,
  work: ImageReviewWork,
  nowMs: number,
  outcome: Finished['outcome'],
  proof?: Finished['proof'],
): Promise<void> {
  await tx.putWork(finishedWork(work, outcome, nowMs, proof))
  await syncPost(tx, appId, post, nowMs)
}

export async function invalidateTrace(tx: ImageReviewTransaction, appId: string, trace: ImageReviewTrace, nowMs: number): Promise<void> {
  await tx.putTrace({ ...trace, state: 'conflict' })
  const work = await tx.getWork(imageReviewWorkId(trace, trace.attempt))
  if (work && (work.state === 'waiting' || work.state === 'done') && work.proof && matchesTrace(work, trace, work.proof)) {
    const post = await currentPost(tx, work)
    if (post) {
      await finishWork(tx, appId, post, work, nowMs, 'unavailable', work.proof)
    }
  }
}

export async function consumeInbox(
  tx: ImageReviewTransaction,
  appId: string,
  inbox: ImageReviewInboxEntry,
  nowMs: number,
): Promise<ImageReviewDiagnostic[]> {
  if (inbox.appId !== appId || (inbox.state !== 'pending' && inbox.state !== 'conflict')) {
    return []
  }
  const trace = await tx.getTrace(inbox.id)
  const hasConflict = inbox.state === 'conflict' || !!inbox.conflict
  const orphanAtMs = Math.min(inbox.purgeAtMs, inbox.receivedAtMs + reviewDeadlineMs)
  if (!trace && nowMs < orphanAtMs) {
    await tx.updateInbox(inbox.id, { state: inbox.state, nextRunAtMs: orphanAtMs })
    return []
  }
  const diagnostics: ImageReviewDiagnostic[] = hasConflict ? ['callbackConflict'] : []
  const work = trace && await tx.getWork(imageReviewWorkId(trace, trace.attempt))
  const proof = work && (work.state === 'waiting' || work.state === 'done') ? work.proof : undefined
  const post = work && await currentPost(tx, work)
  if (trace && work && post && proof && matchesTrace(work, trace, proof)
    && (work.state === 'waiting' || hasConflict)) {
    const sameContent = (await currentFullImage(tx, post, work))?.contentDigest === proof.contentHash
    const outcome = sameContent ? inboxOutcome(appId, work, trace, inbox) : 'unavailable'
    await tx.updateInbox(inbox.id, { state: hasConflict ? 'archived' : 'processed', nextRunAtMs: nowMs })
    await finishWork(tx, appId, post, work, nowMs, outcome, proof)
  }
  else {
    await tx.updateInbox(inbox.id, { state: 'archived', nextRunAtMs: nowMs })
  }
  return diagnostics
}
