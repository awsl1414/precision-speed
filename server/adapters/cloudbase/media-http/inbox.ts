import { createHash } from 'node:crypto'

export interface MediaReviewResult {
  version: number
  errorCode: number
  suggest: 'pass' | 'review' | 'risky' | null
}

export interface MediaReviewObservation {
  appId: string
  traceId: string
  result: MediaReviewResult
}

export interface MediaReviewConflict {
  result: MediaReviewResult
  receivedAtMs: number
}

export interface NewMediaReviewInboxEntry extends MediaReviewObservation {
  id: string
  state: 'pending'
  receivedAtMs: number
  nextRunAtMs: number
  purgeAtMs: number
}

export interface MediaReviewInboxTransaction {
  get: (id: string) => Promise<{ result: MediaReviewResult, conflict?: MediaReviewConflict } | null>
  insert: (entry: NewMediaReviewInboxEntry) => Promise<void>
  markConflict: (id: string, conflict: MediaReviewConflict) => Promise<void>
}

export interface MediaReviewInbox {
  transaction: (work: (transaction: MediaReviewInboxTransaction) => Promise<void>) => Promise<void>
}

const retentionMs = 48 * 60 * 60 * 1000

export function mediaReviewInboxId(appId: string, traceId: string): string {
  return createHash('sha256').update(JSON.stringify(['precision.moderation.inbox.v1', appId, traceId])).digest('hex')
}

export async function deliverMediaReview(inbox: MediaReviewInbox, observation: MediaReviewObservation, receivedAtMs: number): Promise<void> {
  const purgeAtMs = receivedAtMs + retentionMs
  if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs < 0 || !Number.isSafeInteger(purgeAtMs)) {
    throw new Error('收件时钟无效')
  }
  const { appId, traceId, result } = observation
  const id = mediaReviewInboxId(appId, traceId)

  await inbox.transaction(async (transaction) => {
    const stored = await transaction.get(id)
    if (!stored) {
      await transaction.insert({ ...observation, id, state: 'pending', receivedAtMs, nextRunAtMs: receivedAtMs, purgeAtMs })
    }
    else if (!stored.conflict && (stored.result.version !== result.version
      || stored.result.errorCode !== result.errorCode || stored.result.suggest !== result.suggest)) {
      await transaction.markConflict(id, { result, receivedAtMs })
    }
  })
}
