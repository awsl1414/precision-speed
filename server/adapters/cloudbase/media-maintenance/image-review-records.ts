import type { ImageReviewInboxEntry, ImageReviewTrace, ImageReviewWork } from '../../../modules/community-media-review/index.ts'
import type { CloudbaseMediaScope, MediaDocument } from '../business/media-records.ts'
import { imageReviewTraceKey, imageReviewWorkId, imageReviewWorkKind } from '../../../modules/community-media-review/index.ts'
import { digest, id, integer, oneOf, record, text } from '../business/media-records.ts'

export const activeWorkStates = ['pending', 'processing', 'requesting', 'waiting'] as const
export const inactiveWorkStates = ['done', 'cancelled'] as const
export const activeInboxStates = ['pending', 'conflict'] as const
export const inactiveInboxStates = ['processed', 'archived'] as const

export function invalidReviewRecord(): never {
  throw new Error('配图审核数据库记录无效')
}

export function reviewScopeFields(scope: CloudbaseMediaScope, inbox = false) {
  return inbox ? { appId: scope.appId } : { appId: scope.appId, environmentId: scope.environmentId }
}

export function inReviewScope(row: MediaDocument, scope: CloudbaseMediaScope, inbox = false): boolean {
  return row.appId === scope.appId && (inbox || row.environmentId === scope.environmentId)
}

function target(row: MediaDocument) {
  return { postId: id(row.postId), revision: integer(row.revision, 1), imageId: id(row.imageId), attempt: integer(row.attempt, 1) }
}

function proof(value: unknown) {
  const row = record(value)
  return { traceKey: digest(row.traceKey), contentHash: digest(row.contentHash) }
}

export function readWork(row: MediaDocument | null, scope: CloudbaseMediaScope): ImageReviewWork | null {
  if (!row || row.kind !== imageReviewWorkKind || !inReviewScope(row, scope)) {
    return null
  }
  const identity = {
    ...target(row),
    id: digest(row._id),
    kind: imageReviewWorkKind,
    entityId: digest(row.entityId),
    deadlineAtMs: integer(row.deadlineAtMs),
  } as const
  if (identity.id !== imageReviewWorkId(identity, identity.attempt)) {
    invalidReviewRecord()
  }
  const state = oneOf(row.state, ...activeWorkStates, ...inactiveWorkStates)
  if (state === 'cancelled') {
    return { ...identity, state, purgeAtMs: integer(row.purgeAtMs) }
  }
  if (state === 'done') {
    return {
      ...identity,
      state,
      purgeAtMs: integer(row.purgeAtMs),
      outcome: oneOf(row.outcome, 'passed', 'invalid', 'unsupported', 'rejected', 'unavailable'),
      ...(row.proof === undefined ? {} : { proof: proof(row.proof) }),
    }
  }
  const nextRunAtMs = integer(row.nextRunAtMs, 0, identity.deadlineAtMs)
  if (state === 'waiting') {
    return { ...identity, state, nextRunAtMs, proof: proof(row.proof) }
  }
  const leaseVersion = integer(row.leaseVersion)
  if (state === 'requesting') {
    return {
      ...identity,
      state,
      nextRunAtMs,
      leaseVersion,
      contentHash: digest(row.contentHash),
      requestedAtMs: integer(row.requestedAtMs, 0, nextRunAtMs),
    }
  }
  return { ...identity, state, nextRunAtMs, leaseVersion, openId: text(row.openId) }
}

export function readTrace(row: MediaDocument | null, scope: CloudbaseMediaScope): ImageReviewTrace | null {
  if (!row || !inReviewScope(row, scope)) {
    return null
  }
  const requestedAtMs = integer(row.requestedAtMs)
  return {
    ...target(row),
    id: digest(row._id),
    requestedAtMs,
    contentHash: digest(row.contentHash),
    state: oneOf(row.state, 'bound', 'conflict'),
    purgeAtMs: integer(row.purgeAtMs, requestedAtMs),
  }
}

function result(value: unknown): ImageReviewInboxEntry['result'] {
  const row = record(value)
  return {
    version: integer(row.version, Number.MIN_SAFE_INTEGER),
    errorCode: integer(row.errorCode, Number.MIN_SAFE_INTEGER),
    suggest: row.suggest === null ? null : oneOf(row.suggest, 'pass', 'review', 'risky'),
  }
}

export function readInbox(row: MediaDocument | null, scope: CloudbaseMediaScope): ImageReviewInboxEntry | null {
  if (!row || !inReviewScope(row, scope, true)) {
    return null
  }
  const traceId = text(row.traceId)
  const id = digest(row._id)
  if (imageReviewTraceKey(scope.appId, traceId) !== id) {
    invalidReviewRecord()
  }
  const receivedAtMs = integer(row.receivedAtMs)
  const conflict = row.conflict === undefined ? undefined : record(row.conflict)
  return {
    id,
    appId: scope.appId,
    traceId,
    result: result(row.result),
    state: oneOf(row.state, ...activeInboxStates, ...inactiveInboxStates),
    receivedAtMs,
    nextRunAtMs: integer(row.nextRunAtMs),
    purgeAtMs: integer(row.purgeAtMs, receivedAtMs),
    ...(conflict && { conflict: { result: result(conflict.result), receivedAtMs: integer(conflict.receivedAtMs) } }),
  }
}
