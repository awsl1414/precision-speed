import type { RankListItem, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { HistoryPublication, SpeedHistoryRecord } from '../history/index.ts'
import type { EnsureSessionResult, IdentityFailure, IdentityPrompt, IdentitySnapshot } from '../identity/index.ts'
import type { RankingClient } from './client.ts'
import type { RankingPublicationStatus } from './contracts.ts'
import type { RankingScoreCatalog } from './report.ts'
import { toHistoryPublication, toScoreReport } from './report.ts'
import { isCanonicalRoundId, isId, isNonNegativeInteger, isRankStatusData, isRecordId, isScoreReport, RANKING_WINDOW_MS } from './validation.ts'

type Identity = ReturnType<typeof import('../identity/index.ts').createIdentityClient>
type Action = 'publish-score' | 'withdraw-score' | 'delete-published-history'
type SessionAction = Action | 'withdraw-ranking-score'
type Intent = (
  | { action: 'publish', report: ScoreReportV1 }
  | { action: 'withdraw', recordId: string }
) & { revision: number, mutation: CloudMutationV1, unknown: boolean }

export interface RankingPublicationCatalog extends RankingScoreCatalog {
  getCombination: (pair: Parameters<RankingScoreCatalog['getCombination']>[0]) => (
    NonNullable<ReturnType<RankingScoreCatalog['getCombination']>> & { readonly nodeLabel: string }
  ) | undefined
}

export interface RankingPublicationPreview {
  readonly report: Readonly<ScoreReportV1>
  readonly nodeLabel: string
  readonly source: 'userShared'
  readonly expiresAtMs: number
}

export type PublicationConfirmationResult
  = | { status: 'complete', publication?: RankingPublicationStatus }
    | { status: 'busy' | 'cancelled' | 'confirm-again' | 'unknown' | 'stale' }
    | { status: 'invalid' | 'expired' | 'not-configured' }
    | { status: 'failed', error: IdentityFailure }

interface RoundPublication {
  roundId: string
  finishedAtMs: number
  verified: RankingPublicationStatus
  pending?: Intent
}

export interface PublicationJournal {
  read: () => unknown
  write: (entries: readonly RoundPublication[]) => void
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function restoreIntent(value: unknown, roundId: string, finishedAtMs: number): Intent | undefined {
  const { action, report, recordId, revision, mutation, unknown } = fields(value)
  const { requestId, startedAtMs } = fields(mutation)
  if (!isNonNegativeInteger(revision) || !isId(requestId) || !isNonNegativeInteger(startedAtMs) || typeof unknown !== 'boolean') {
    return undefined
  }
  const common = { revision, mutation: { requestId, startedAtMs }, unknown }
  if (action === 'publish' && isScoreReport(report) && report.roundId === roundId && report.finishedAtMs === finishedAtMs) {
    return { action, report, ...common }
  }
  return action === 'withdraw' && isRecordId(recordId) ? { action, recordId, ...common } : undefined
}

function restoreRounds(journal?: PublicationJournal): Map<string, RoundPublication> {
  const rounds = new Map<string, RoundPublication>()
  try {
    const entries = journal?.read()
    if (Array.isArray(entries)) {
      for (const value of entries) {
        const { roundId, finishedAtMs, verified, pending } = fields(value)
        if (isCanonicalRoundId(roundId) && isNonNegativeInteger(finishedAtMs) && isRankStatusData(verified)
          && (verified.state === 'unpublished' || verified.expiresAtMs === finishedAtMs + RANKING_WINDOW_MS)) {
          rounds.set(roundId, { roundId, finishedAtMs, verified, pending: restoreIntent(pending, roundId, finishedAtMs) })
        }
      }
    }
  }
  catch {}
  return rounds
}

const unpublished = { state: 'unpublished', revision: 0 } as const
const complete = { status: 'complete' } as const
const unavailable = { status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } } as const
const sessionChanged = { status: 'failed', error: { code: 'AUTH_REQUIRED', retryable: true } } as const
const notOwner = { status: 'failed', error: { code: 'NOT_FOUND', retryable: false } } as const
const stale = { status: 'stale' } as const

export function createRankingPublication({ client, identity, catalog, createRequestId, configured = true, journal }: {
  client: Pick<RankingClient, 'status' | 'publish' | 'withdraw' | 'serverNowMs'>
  identity: Pick<Identity, 'currentCredential' | 'ensureSession' | 'getSnapshot' | 'invalidateSession' | 'login' | 'cancelLogin'>
  catalog: RankingPublicationCatalog
  createRequestId: () => string
  configured?: boolean
  journal?: PublicationJournal
}) {
  const rounds = restoreRounds(journal)
  const active = new Set<string>()
  let loginOwner: object | undefined

  function persist(): void {
    try {
      journal?.write([...rounds.values()].filter(round => round.pending || round.verified.state !== 'unpublished'))
    }
    catch {}
  }

  function findRound(record: SpeedHistoryRecord): RoundPublication {
    const existing = rounds.get(record.id)
    if (existing) {
      return existing
    }
    const round: RoundPublication = { roundId: record.id, finishedAtMs: record.completedAt, verified: unpublished }
    rounds.set(record.id, round)
    return round
  }

  function preview(record: SpeedHistoryRecord): RankingPublicationPreview | null {
    const pending = rounds.get(record.id)?.pending
    const report = pending?.action === 'publish' ? pending.report : toScoreReport(record, catalog)
    if (!report) {
      return null
    }
    const combination = catalog.getCombination(report)
    if (!combination?.acceptsReports || !combination.nodeLabel || !combination.networkTypes.includes(report.networkType)
      || report.downloadBps > combination.maxDownloadBps || report.uploadBps > combination.maxUploadBps) {
      return null
    }
    return { report, nodeLabel: combination.nodeLabel, source: 'userShared', expiresAtMs: report.finishedAtMs + RANKING_WINDOW_MS }
  }

  function getSnapshot(record: SpeedHistoryRecord) {
    const candidate = preview(record)
    const now = client.serverNowMs()
    const verified = rounds.get(record.id)?.verified ?? unpublished
    const publication = toHistoryPublication(verified, now)
    const expiresAtMs = verified.state === 'unpublished' ? candidate?.expiresAtMs : verified.expiresAtMs
    const eligibility = verified.state === 'ended' || (expiresAtMs !== undefined && expiresAtMs <= now)
      ? 'expired'
      : !candidate
          ? 'invalid'
          : candidate.report.finishedAtMs > now
            ? 'invalid-time'
            : !configured ? 'not-configured' : 'ready'
    const unknown = !!rounds.get(record.id)?.pending?.unknown && record.completedAt + RANKING_WINDOW_MS > now
    return { publication, eligibility, preview: candidate, unknown, expiresAtMs, asOfMs: now } as const
  }

  function newMutation(): CloudMutationV1 {
    return { requestId: createRequestId(), startedAtMs: client.serverNowMs() }
  }

  async function verify(record: SpeedHistoryRecord, round: RoundPublication, sessionToken: string): Promise<PublicationConfirmationResult> {
    const result = await client.status(record.id, sessionToken)
    if (!result.ok) {
      if (result.error.code === 'AUTH_REQUIRED') {
        identity.invalidateSession(sessionToken)
      }
      return result.kind === 'not-configured' ? { status: 'not-configured' } : { status: 'failed', error: result.error }
    }
    const status = result.data
    if (identity.currentCredential()?.sessionToken !== sessionToken) {
      return sessionChanged
    }
    if (status.state === 'unpublished' && round.verified.state !== 'unpublished') {
      return notOwner
    }
    if (status.state !== 'unpublished' && (status.expiresAtMs !== record.completedAt + RANKING_WINDOW_MS
      || status.revision < round.verified.revision
      || (round.verified.state !== 'unpublished' && status.recordId !== round.verified.recordId))) {
      return unavailable
    }
    const changed = round.verified.revision !== status.revision || round.verified.state !== status.state
    round.verified = status
    const pending = round.pending
    if (pending && (status.revision > pending.revision || status.state === 'ended')) {
      round.pending = undefined
      persist()
    }
    else if (changed) {
      persist()
    }
    return complete
  }

  async function runExclusive<T>(id: string, operation: () => Promise<T>): Promise<T | { status: 'busy' }> {
    if (active.has(id)) {
      return { status: 'busy' }
    }
    active.add(id)
    try {
      return await operation()
    }
    finally {
      active.delete(id)
    }
  }

  async function readUnlocked(record: SpeedHistoryRecord): Promise<HistoryPublication> {
    const snapshot = getSnapshot(record)
    const registered = record.nodeId && record.methodId && catalog.getCombination({ nodeId: record.nodeId, methodId: record.methodId })
    const known = snapshot.publication.status !== 'private' || !!rounds.get(record.id)?.pending
    if (!isCanonicalRoundId(record.id) || record.id.startsWith('local-') || !(registered || known)
      || record.completedAt + RANKING_WINDOW_MS <= snapshot.asOfMs || snapshot.publication.status === 'expired') {
      return snapshot.publication
    }
    const credential = identity.currentCredential()
    if (!credential || !configured) {
      if (snapshot.publication.status === 'published' && !snapshot.unknown) {
        return snapshot.publication
      }
      throw new Error('暂未核对公开状态')
    }
    const result = await verify(record, findRound(record), credential.sessionToken)
    if (result.status !== 'complete') {
      throw new Error('暂未核对公开状态')
    }
    const current = getSnapshot(record)
    if (current.unknown) {
      throw new Error('上次公开操作结果待核对')
    }
    return current.publication
  }

  function withCheckedStatus<T>(record: SpeedHistoryRecord, apply: (state: HistoryPublication) => T | Promise<T>) {
    return runExclusive(record.id, async () => apply(await readUnlocked(record)))
  }

  async function read(record: SpeedHistoryRecord): Promise<HistoryPublication> {
    const current = await withCheckedStatus(record, state => state)
    if (current.status === 'busy') {
      throw new Error('公开状态正在更新')
    }
    return current
  }

  function createFlow(action: SessionAction, key: string, perform: (flow: {
    ensureSession: (options?: { resultSaved?: boolean }) => Promise<EnsureSessionResult>
    isDisposed: () => boolean
  }) => Promise<PublicationConfirmationResult>) {
    const owner = {}
    let disposed = false

    function prompt(snapshot: IdentitySnapshot): IdentityPrompt | null {
      return loginOwner === owner && snapshot.prompt?.action === action ? snapshot.prompt : null
    }

    function cancelLogin(): void {
      if (loginOwner === owner) {
        identity.cancelLogin()
      }
    }

    async function ensureSession(options?: { resultSaved?: boolean }): Promise<EnsureSessionResult> {
      if (loginOwner || identity.getSnapshot().prompt) {
        return { status: 'busy' }
      }
      loginOwner = owner
      try {
        const session = await identity.ensureSession(action, options)
        return disposed ? { status: 'cancelled' } : session
      }
      finally {
        loginOwner = undefined
      }
    }

    return {
      confirm: (): Promise<PublicationConfirmationResult> => runExclusive(key, () => disposed
        ? Promise.resolve({ status: 'cancelled' })
        : perform({ ensureSession, isDisposed: () => disposed })),
      prompt,
      login: () => loginOwner === owner ? identity.login() : undefined,
      cancelLogin,
      dispose() {
        disposed = true
        cancelLogin()
      },
    }
  }

  function createConfirmation(record: SpeedHistoryRecord, action: Action, options: { resultSaved?: boolean, checkOnly?: boolean } = {}) {
    const round = findRound(record)
    let reviewedRevision = round.verified.revision
    let reviewedSessionToken = identity.currentCredential()?.sessionToken

    return createFlow(action, record.id, async ({ ensureSession, isDisposed }) => {
      const publishing = action === 'publish-score'
      const desired = publishing ? 'publish' : 'withdraw'
      function finish(): PublicationConfirmationResult {
        round.pending = undefined
        persist()
        return complete
      }
      function eligibility(): PublicationConfirmationResult | undefined {
        const current = getSnapshot(record)
        if (!publishing) {
          return current.publication.status === 'expired' ? finish() : undefined
        }
        switch (current.eligibility) {
          case 'ready': return undefined
          case 'expired': return { status: 'expired' }
          case 'not-configured': return { status: 'not-configured' }
          default: return { status: 'invalid' }
        }
      }
      if (!options.checkOnly) {
        const blocked = eligibility()
        if (blocked) {
          return blocked
        }
      }
      else if (record.completedAt + RANKING_WINDOW_MS <= client.serverNowMs()) {
        return complete
      }
      if (!configured) {
        return { status: 'not-configured' }
      }
      if (!isCanonicalRoundId(record.id) || record.id.startsWith('local-')) {
        return { status: 'invalid' }
      }
      const session = await ensureSession(options)
      if (session.status !== 'ready' && session.status !== 'confirm-again') {
        return session
      }
      const credential = session.status === 'ready' ? session.credential : identity.currentCredential()
      if (!credential) {
        return unavailable
      }
      const checked = await verify(record, round, credential.sessionToken)
      if (isDisposed()) {
        return { status: 'cancelled' }
      }
      if (checked.status !== 'complete') {
        return round.pending?.unknown ? { status: 'unknown' } : checked
      }
      if (identity.currentCredential()?.sessionToken !== credential.sessionToken) {
        return sessionChanged
      }
      const verified = round.verified
      if (options.checkOnly) {
        return round.pending?.unknown && verified.state !== 'published' ? { status: 'unknown' } : complete
      }
      const reached = publishing ? verified.state === 'published' : verified.state === 'withdrawn' || verified.state === 'ended'
      const needsSessionConfirmation = reviewedSessionToken !== credential.sessionToken
      if (session.status === 'confirm-again' || needsSessionConfirmation || (reviewedRevision !== verified.revision && !reached)) {
        reviewedRevision = verified.revision
        reviewedSessionToken = credential.sessionToken
        return publishing ? eligibility() ?? { status: 'confirm-again' } : { status: 'confirm-again' }
      }
      if (round.pending?.unknown && round.pending.action !== desired) {
        return { status: 'unknown' }
      }
      if (reached) {
        return finish()
      }
      const rechecked = eligibility()
      if (rechecked) {
        return rechecked
      }
      const candidate = preview(record)
      const input = publishing && candidate
        ? { action: 'publish', report: candidate.report } as const
        : !publishing && verified.state === 'published'
            ? { action: 'withdraw', recordId: verified.recordId } as const
            : null
      if (!input) {
        return round.pending?.unknown ? { status: 'unknown' } : notOwner
      }
      const intent = round.pending?.action === desired
        ? round.pending
        : {
            ...input,
            revision: verified.revision,
            mutation: newMutation(),
            unknown: false,
          }
      const previouslyUnknown = intent.unknown
      intent.unknown = true
      round.pending = intent
      persist()
      const result = intent.action === 'publish'
        ? await client.publish(intent.report, intent.revision, credential.sessionToken, intent.mutation)
        : await client.withdraw(intent.recordId, intent.revision, credential.sessionToken, intent.mutation)
      if (identity.currentCredential()?.sessionToken !== credential.sessionToken) {
        return sessionChanged
      }
      if (result.ok) {
        round.verified = result.data
        if (intent.action === 'publish' ? result.data.state === 'published' : result.data.state !== 'published') {
          return finish()
        }
        round.pending = undefined
        persist()
        reviewedRevision = result.data.revision
        return eligibility() ?? { status: 'confirm-again' }
      }
      if (result.error.code === 'AUTH_REQUIRED') {
        identity.invalidateSession(credential.sessionToken)
      }
      if (result.outcome === 'unknown') {
        const checked = await verify(record, round, credential.sessionToken)
        if (checked.status === 'complete') {
          const status = getSnapshot(record).publication.status
          if (intent.action === 'publish' ? status === 'published' : status === 'withdrawn' || status === 'expired') {
            return finish()
          }
          if (round.pending !== intent) {
            reviewedRevision = round.verified.revision
            return { status: 'confirm-again' }
          }
        }
        return { status: 'unknown' }
      }
      intent.unknown = previouslyUnknown
      if (result.error.code === 'CONFLICT' || result.error.code === 'REQUEST_EXPIRED') {
        const checked = await verify(record, round, credential.sessionToken)
        if (checked.status === 'complete') {
          round.pending = undefined
          persist()
          reviewedRevision = round.verified.revision
          return eligibility() ?? { status: 'confirm-again' }
        }
        persist()
        return intent.unknown ? { status: 'unknown' } : checked
      }
      if (!intent.unknown && !result.error.retryable && result.error.code !== 'AUTH_REQUIRED') {
        round.pending = undefined
      }
      persist()
      return result.kind === 'not-configured' ? { status: 'not-configured' } : { status: 'failed', error: result.error }
    })
  }

  function createListWithdrawal(item: Readonly<RankListItem>, sessionToken: string) {
    const { recordId, mineRevision, expiresAtMs } = item
    if (!configured || !item.mine || mineRevision === undefined
      || identity.currentCredential()?.sessionToken !== sessionToken) {
      return
    }
    const local = [...rounds.values()].find(round => round.verified.state !== 'unpublished' && round.verified.recordId === recordId)
    let mutation: CloudMutationV1 | undefined
    let needsRefresh = false

    return createFlow('withdraw-ranking-score', local?.roundId ?? recordId, async ({ ensureSession, isDisposed }) => {
      if (needsRefresh || identity.currentCredential()?.sessionToken !== sessionToken) {
        return stale
      }
      if (client.serverNowMs() >= expiresAtMs) {
        return { status: 'expired' }
      }
      const session = await ensureSession()
      if (session.status !== 'ready') {
        return session.status === 'confirm-again' ? stale : session
      }
      if (isDisposed()) {
        return { status: 'cancelled' }
      }
      if (session.credential.sessionToken !== sessionToken || identity.currentCredential()?.sessionToken !== sessionToken) {
        return stale
      }
      if (client.serverNowMs() >= expiresAtMs) {
        return { status: 'expired' }
      }
      mutation ??= newMutation()
      const result = await client.withdraw(recordId, mineRevision, sessionToken, mutation)
      if (identity.currentCredential()?.sessionToken !== sessionToken) {
        return stale
      }
      if (!result.ok) {
        if (result.error.code === 'AUTH_REQUIRED') {
          identity.invalidateSession(sessionToken)
        }
        if (result.error.code === 'CONFLICT' || result.error.code === 'REQUEST_EXPIRED'
          || result.error.code === 'AUTH_REQUIRED' || result.error.code === 'NOT_FOUND') {
          needsRefresh = true
          return stale
        }
        return result.outcome === 'unknown' ? { status: 'unknown' } : { status: 'failed', error: result.error }
      }
      const status = result.data
      if (status.state === 'unpublished' || status.state === 'published' || status.expiresAtMs !== expiresAtMs) {
        needsRefresh = true
        return stale
      }
      if (local && local.verified.revision <= status.revision && local.verified.state !== 'ended') {
        local.verified = status
        if (local.pending && local.pending.revision < status.revision) {
          local.pending = undefined
        }
        persist()
      }
      return { status: 'complete', publication: status }
    })
  }

  return { getSnapshot, read, createConfirmation, createListWithdrawal, withCheckedStatus }
}

export type RankingPublication = ReturnType<typeof createRankingPublication>
export type RankingPublicationConfirmation = ReturnType<RankingPublication['createConfirmation']>
