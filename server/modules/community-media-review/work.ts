import type { ImageReviewDiagnostic, ImageReviewOptions, ImageReviewWork } from './ports.ts'
import { imageReviewWorkKind } from './ports.ts'
import { consumeInbox, currentFullImage, currentImage, currentPost, finishWork, invalidateTrace } from './progress.ts'
import { cancelledWork, imageReviewTraceKey, isDigest, reviewRetentionMs, workIdentity } from './submission.ts'

type Processing = Extract<ImageReviewWork, { state: 'pending' | 'processing' }>
type Requesting = Extract<ImageReviewWork, { state: 'requesting' }>
type DerivationIssue = 'invalid' | 'unsupported'
const maxProcessingLeases = 3

function ownsLease(work: ImageReviewWork | null, lease: Processing | Requesting, nowMs: number): boolean {
  return !!work && work.state === lease.state && 'leaseVersion' in work
    && work.leaseVersion === lease.leaseVersion && work.nextRunAtMs > nowMs
}

function validTraceId(traceId: string | undefined): traceId is string {
  return typeof traceId === 'string' && traceId.length > 0 && traceId.length <= 128 && !/[^\w.-]/.test(traceId)
}

export function createImageReviewWork({ appId, store, processor, gateway, leaseMs, now }: ImageReviewOptions & { now: () => number }) {
  async function claim(id: string, stopAtMs: number): Promise<{ work: Processing, derive: boolean } | { diagnostics: ImageReviewDiagnostic[] }> {
    return store.transaction(async (tx) => {
      const work = await tx.getWork(id)
      const nowMs = now()
      if (!work || work.kind !== imageReviewWorkKind || work.state === 'done' || work.state === 'cancelled'
        || work.nextRunAtMs > nowMs || stopAtMs <= nowMs) {
        return { diagnostics: [] }
      }
      const post = await currentPost(tx, work)
      if (!post || ((work.state === 'pending' || work.state === 'processing') && post.state !== 'pending')) {
        await tx.putWork(cancelledWork(work, nowMs))
        return { diagnostics: [] }
      }
      if (work.state === 'waiting') {
        const inbox = await tx.getInbox(work.proof.traceKey)
        let diagnostics: ImageReviewDiagnostic[] = []
        if (inbox && (inbox.state === 'pending' || inbox.state === 'conflict') && inbox.appId === appId) {
          diagnostics = await consumeInbox(tx, appId, inbox, nowMs)
          if ((await tx.getWork(id))?.state !== 'waiting') {
            return { diagnostics }
          }
        }
        await finishWork(tx, appId, post, work, nowMs, 'unavailable')
        return { diagnostics }
      }
      if (work.state === 'requesting' || work.deadlineAtMs <= nowMs || work.leaseVersion >= maxProcessingLeases) {
        await finishWork(tx, appId, post, work, nowMs, 'unavailable')
        return { diagnostics: [] }
      }
      const image = await currentImage(tx, post, work)
      const derive = !image?.variants?.full
      const derivationUntilMs = image?.derivation?.writeUntilMs ?? 0
      if (derive && derivationUntilMs > nowMs) {
        await tx.putWork({ ...work, state: 'pending', nextRunAtMs: Math.min(work.deadlineAtMs, derivationUntilMs) })
        return { diagnostics: [] }
      }
      const claimed: Processing = {
        ...work,
        state: 'processing',
        leaseVersion: work.leaseVersion + 1,
        nextRunAtMs: Math.min(work.deadlineAtMs, nowMs + leaseMs),
      }
      await tx.putWork(claimed)
      return { work: claimed, derive }
    }, { stopAtMs })
  }

  async function deriveImage(work: Processing, stopAtMs: number): Promise<DerivationIssue | undefined> {
    const { postId, revision, imageId } = work
    const target = { postId, revision, imageId }
    try {
      const workDeadline = Math.min(stopAtMs, work.nextRunAtMs)
      if (workDeadline <= now()) {
        return
      }
      const reservation = await processor.beginDerivation(target, workDeadline)
      if (!reservation) {
        return
      }
      const { attemptId, sealed, keys, writeUntilMs } = reservation
      const deadline = Math.min(writeUntilMs, workDeadline)
      if (deadline <= now()) {
        return
      }
      const result = await processor.process({ attemptId, sealed, keys, writeUntilMs: deadline })
      if (now() >= deadline) {
        return
      }
      if (result.outcome === 'invalid' || result.outcome === 'unsupported') {
        return result.outcome
      }
      if (result.outcome === 'sanitized') {
        await processor.commitDerivation(target, attemptId, result.variants, deadline)
      }
    }
    catch {
      return undefined
    }
  }

  async function prepareRequest(work: Processing, problem: DerivationIssue | undefined, stopAtMs: number) {
    return store.transaction(async (tx) => {
      const latest = await tx.getWork(work.id)
      const nowMs = now()
      if (!ownsLease(latest, work, nowMs)) {
        return null
      }
      const post = await currentPost(tx, work)
      if (post?.state !== 'pending') {
        await tx.putWork(cancelledWork(work, nowMs))
        return null
      }
      if (problem) {
        await finishWork(tx, appId, post, work, nowMs, problem)
        return null
      }
      const image = await currentImage(tx, post, work)
      const full = image?.variants?.full
      if (!full || !isDigest(full.contentDigest) || stopAtMs <= nowMs) {
        if (work.leaseVersion >= maxProcessingLeases) {
          await finishWork(tx, appId, post, work, nowMs, 'unavailable')
          return null
        }
        const backoffAtMs = nowMs + 1000 * 2 ** work.leaseVersion
        const nextRunAtMs = Math.min(work.deadlineAtMs, Math.max(backoffAtMs, image?.derivation?.writeUntilMs ?? 0))
        await tx.putWork({ ...work, state: 'pending', nextRunAtMs })
        return null
      }
      const requesting: Requesting = {
        ...workIdentity(work),
        state: 'requesting',
        leaseVersion: work.leaseVersion,
        nextRunAtMs: work.nextRunAtMs,
        contentHash: full.contentDigest,
        requestedAtMs: nowMs,
      }
      await tx.putWork(requesting)
      return { requesting, full }
    }, { stopAtMs: Math.min(stopAtMs, work.nextRunAtMs) })
  }

  async function bindTrace(work: Requesting, traceId: string | undefined, stopAtMs: number): Promise<ImageReviewDiagnostic[]> {
    return store.transaction(async (tx) => {
      const latest = await tx.getWork(work.id)
      const nowMs = now()
      if (!ownsLease(latest, work, nowMs)) {
        return []
      }
      const post = await currentPost(tx, work)
      if (!post) {
        await tx.putWork(cancelledWork(work, nowMs))
        return []
      }
      if (!validTraceId(traceId) || (await currentFullImage(tx, post, work))?.contentDigest !== work.contentHash) {
        await finishWork(tx, appId, post, work, nowMs, 'unavailable')
        return []
      }

      const traceKey = imageReviewTraceKey(appId, traceId)
      const existing = await tx.getTrace(traceKey)
      if (existing) {
        await invalidateTrace(tx, appId, existing, nowMs)
        await finishWork(tx, appId, post, work, nowMs, 'unavailable')
        return ['traceCollision']
      }
      const { postId, revision, imageId, attempt, contentHash, requestedAtMs, deadlineAtMs } = work
      const proof = { traceKey, contentHash }
      await tx.putTrace({ id: traceKey, postId, revision, imageId, attempt, contentHash, requestedAtMs, state: 'bound', purgeAtMs: nowMs + reviewRetentionMs })
      await tx.putWork({ ...workIdentity(work), state: 'waiting', proof, nextRunAtMs: deadlineAtMs })
      const inbox = await tx.getInbox(traceKey)
      return inbox ? consumeInbox(tx, appId, inbox, nowMs) : []
    }, { stopAtMs: Math.min(stopAtMs, work.nextRunAtMs) })
  }

  async function processWork(id: string, stopAtMs: number): Promise<ImageReviewDiagnostic[]> {
    const claimed = await claim(id, stopAtMs)
    if ('diagnostics' in claimed) {
      return claimed.diagnostics
    }
    const { work, derive } = claimed
    const problem = derive ? await deriveImage(work, stopAtMs) : undefined
    if (now() >= Math.min(stopAtMs, work.nextRunAtMs)) {
      return []
    }
    const prepared = await prepareRequest(work, problem, stopAtMs)
    if (!prepared) {
      return []
    }
    const requestDeadline = Math.min(prepared.requesting.nextRunAtMs, stopAtMs)
    let traceId: string | undefined
    if (now() < requestDeadline) {
      try {
        const result = await gateway.request({ appId, openId: work.openId, full: prepared.full, stopAtMs: requestDeadline })
        traceId = result.outcome === 'accepted' ? result.traceId : undefined
      }
      catch {
        traceId = undefined
      }
    }
    return now() < requestDeadline ? bindTrace(prepared.requesting, traceId, requestDeadline) : []
  }

  return { processWork }
}
