import type { HubTask } from '../../platform/hub/transport.ts'
import type { WriteSpec } from './hub-r7-actions.ts'
import type { CommunityResult } from './hub-r7-response.ts'
import type { CommunitySession } from './hub-r7-session.ts'
import { integer, record } from './hub-r7-contract.ts'
import { fail, ok } from './hub-r7-response.ts'
import { delivered, freezeJson, sameSession } from './hub-r7-session-utils.ts'

const ACTION_WINDOW = 7 * 24 * 60 * 60 * 1000
const FUTURE_SKEW = 5 * 60 * 1000
const ACTION_KEY = /^[\u0021-\u007E]{1,128}$/
// 标注为 string[] 而不是 as const：`includes` 在字面量元组上只接受元组元素类型，
// 会把 `error.code` 这类更宽的 ServiceCode 判为类型错误。运行时行为不变。
const LOCAL_FAILURE: readonly string[] = ['UNAVAILABLE', 'SESSION_CHANGED', 'CANCELLED', 'PROTOCOL']

type Member = Extract<CommunitySession, { kind: 'member' }>
export interface ActionHeaders {
  readonly key: string
  readonly startedAtMs: number
}
export interface ConfirmedAction<T> {
  readonly receipt: T
}
export type WriteOutcome<T> = { readonly attribution: 'confirmed', readonly receipt: T, readonly httpStatus: number }
  | { readonly attribution: 'not-sent' | 'rejected' | 'unknown' | 'superseded' | 'unattributed', readonly error: Extract<CommunityResult<never>, { ok: false }>['error'] }

type PendingState = 'ready' | 'running' | 'retry' | 'unknown' | 'closed'
interface PendingAction<T> {
  readonly spec: WriteSpec<T>
  readonly action: ActionHeaders
  readonly owner: Member
  readonly slot: string
  readonly firstDraft?: string
  state: PendingState
  terminal?: WriteOutcome<T>
  notBefore?: number
}

interface LedgerOptions {
  readonly current: () => CommunitySession | undefined
  readonly isCurrent: (session: CommunitySession) => boolean
  readonly canWrite: () => boolean
  readonly now: () => number
  readonly send: <T>(session: Member, spec: WriteSpec<T>, action: ActionHeaders) => HubTask<CommunityResult<{ status: number, data: T }>>
}

export function createWriteLedger({ current, isCurrent, canWrite, now, send }: LedgerOptions) {
  const pending = new WeakMap<ConfirmedAction<unknown>, PendingAction<unknown>>()
  const keys = new Set<string>()
  const blocked = new Set<string>()
  const unresolvedFirstPosts = new Set<string>()

  function member(): Member | undefined {
    const session = current()
    return session?.kind === 'member' ? session : undefined
  }
  function prepare<T>(spec: WriteSpec<T> | undefined, action: ActionHeaders): CommunityResult<ConfirmedAction<T>> {
    if (!spec || !record(action) || Object.keys(action).length !== 2 || typeof action.key !== 'string'
      || !ACTION_KEY.test(action.key) || action.key.trim() !== action.key || !integer(action.startedAtMs)) {
      return fail('BAD_REQUEST')
    }
    if (!canWrite()) {
      return fail('UNAVAILABLE')
    }
    const owner = member()
    if (!owner) {
      return fail(current()?.kind === 'guest' ? 'AUTH_REQUIRED' : 'UNAVAILABLE')
    }
    const key = JSON.stringify([owner.userId, spec.family, action.key])
    const { postId, replyId, draftId } = spec.targets
    const target = replyId ? ['reply', replyId] : postId ? ['post', postId] : ['draft', draftId]
    const slot = JSON.stringify([owner.userId, spec.family, target])
    if (keys.has(key) || blocked.has(slot)) {
      return fail('CONFLICT')
    }
    const draft = spec.family === 'submit' && spec.targets.draftId ? JSON.stringify([owner.userId, spec.targets.draftId]) : undefined
    if (draft && spec.targets.postId && unresolvedFirstPosts.has(draft)) {
      return fail('CONFLICT')
    }
    const handle = Object.freeze({}) as ConfirmedAction<T>
    const entry: PendingAction<T> = {
      spec,
      action: { key: action.key, startedAtMs: action.startedAtMs },
      owner,
      slot,
      state: 'ready',
      ...(draft && !spec.targets.postId && { firstDraft: draft }),
    }
    keys.add(key)
    blocked.add(slot)
    pending.set(handle, entry)
    return ok(handle)
  }
  function fromHandle<T>(handle: ConfirmedAction<T>) {
    return pending.get(handle) as PendingAction<T> | undefined
  }
  function close<T>(entry: PendingAction<T>, outcome: WriteOutcome<T>, releaseSlot: boolean, releaseDraft: boolean): WriteOutcome<T> {
    entry.state = 'closed'
    if (releaseSlot) {
      blocked.delete(entry.slot)
    }
    if (releaseDraft && entry.firstDraft) {
      unresolvedFirstPosts.delete(entry.firstDraft)
    }
    entry.terminal = freezeJson(outcome)
    return entry.terminal
  }
  function confirm<T>(handle: ConfirmedAction<T>): HubTask<WriteOutcome<T>> {
    const entry = fromHandle(handle)
    const session = member()
    function unsent(code: 'AUTH_REQUIRED' | 'SESSION_CHANGED' | 'UNAVAILABLE' | 'BAD_REQUEST' | 'REQUEST_EXPIRED' | 'CONFLICT') {
      return delivered<WriteOutcome<T>>({ attribution: 'not-sent', error: fail(code).error })
    }
    if (!canWrite()) {
      return unsent('UNAVAILABLE')
    }
    if (!entry) {
      return unsent('BAD_REQUEST')
    }
    if (!session) {
      return unsent(current()?.kind === 'guest' ? 'AUTH_REQUIRED' : 'UNAVAILABLE')
    }
    if (entry.owner.userId !== session.userId || (entry.state === 'ready' && !sameSession(session, entry.owner))) {
      return unsent('SESSION_CHANGED')
    }
    if (entry.terminal) {
      return delivered(entry.terminal)
    }
    if (entry.state === 'running') {
      return unsent('CONFLICT')
    }
    const clock = now()
    if (!integer(clock) || entry.action.startedAtMs - clock > FUTURE_SKEW) {
      return unsent('BAD_REQUEST')
    }
    if (clock - entry.action.startedAtMs >= ACTION_WINDOW) {
      return unsent('REQUEST_EXPIRED')
    }
    if (entry.notBefore !== undefined && clock < entry.notBefore) {
      return delivered<WriteOutcome<T>>({
        attribution: 'not-sent',
        error: fail('RATE_LIMITED', { retryAfterSeconds: Math.ceil((entry.notBefore - clock) / 1000) }).error,
      })
    }

    const before = entry.state
    entry.state = 'running'
    const { spec, firstDraft } = entry
    if (firstDraft) {
      unresolvedFirstPosts.add(firstDraft)
    }
    const work = send(session, spec, entry.action)
    return {
      cancel: work.cancel,
      result: work.result.then(result => settleAction(entry, result.ok && !isCurrent(session) ? fail('SESSION_CHANGED') : result, before)),
    }
  }

  function settleAction<T>(entry: PendingAction<T>, result: CommunityResult<{ status: number, data: T }>, before: PendingState): WriteOutcome<T> {
    if (result.ok) {
      return close(entry, { attribution: 'confirmed', receipt: result.value.data, httpStatus: result.value.status }, !entry.firstDraft, true)
    }

    const { error } = result
    const retry = error.code === 'RATE_LIMITED' || (error.code === 'REVIEW_UNAVAILABLE' && entry.spec.family === 'reply')
    const uncertain = LOCAL_FAILURE.includes(error.code) || error.code === 'AUTH_REQUIRED'
    if (error.retryAfterSeconds !== undefined) {
      entry.notBefore = now() + error.retryAfterSeconds * 1000
    }
    if (retry || uncertain) {
      entry.state = uncertain || before === 'unknown' ? 'unknown' : 'retry'
      return { attribution: entry.state === 'unknown' ? 'unknown' : 'rejected', error }
    }
    if (error.receiptConflict === 'submission_superseded') {
      return close(entry, { attribution: 'superseded', error }, !entry.firstDraft, true)
    }
    if (error.receiptConflict === 'action_unattributed') {
      return close(entry, { attribution: 'unattributed', error }, false, false)
    }
    const reviewed = error.code === 'CONTENT_REJECTED' || error.code === 'REVIEW_UNAVAILABLE'
    if (before === 'unknown' && !reviewed) {
      return close(entry, { attribution: 'unknown', error }, false, false)
    }
    const boundDraft = entry.firstDraft && (reviewed || error.code === 'CONFLICT')
    return close(entry, { attribution: 'rejected', error }, !boundDraft, true)
  }

  function discardUnsent<T>(handle: ConfirmedAction<T>) {
    const entry = fromHandle(handle)
    if (entry?.state !== 'ready' || member()?.userId !== entry.owner.userId) {
      return false
    }
    pending.delete(handle)
    blocked.delete(entry.slot)
    return true
  }

  function targetsFor<T>(handle: ConfirmedAction<T>, session: CommunitySession) {
    const entry = fromHandle(handle)
    if (entry && session.kind === 'member' && session.userId === entry.owner.userId) {
      return { ...entry.spec.targets, family: entry.spec.family }
    }
  }
  return { prepare, confirm, discardUnsent, targetsFor }
}
