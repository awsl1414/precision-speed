import type { RankCompareData, RankListItem, ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { createSpeedHistory, SpeedHistoryRecord } from '../history/index.ts'
import type { SpeedTestClock } from '../speed-test/contracts.ts'
import type { RankingClient } from './client.ts'
import type { RankingClientFailure, RankingPublicationStatus } from './contracts.ts'
import type { RankingScoreCatalog } from './report.ts'
import { toScoreReport } from './report.ts'
import { isInRankingWindow, MAX_CHECK_RECORD_IDS, RANKING_WINDOW_MS } from './validation.ts'

type DownloadTarget = 50 | 75 | 90
const downloadTargets: readonly DownloadTarget[] = [50, 75, 90]

export function nextDownloadTarget(downloadPercentile: number): DownloadTarget | null {
  return downloadTargets.find(target => target > downloadPercentile) ?? null
}

interface ComparisonCandidate {
  readonly status: 'candidate'
  readonly record: SpeedHistoryRecord
  readonly report: ScoreReportV1
}

type ComparisonSelection = ComparisonCandidate | { readonly status: 'empty' | 'history-failed' }

export type RankingComparisonState
  = | { readonly status: 'idle' | 'empty' | 'history-failed' }
    | { readonly status: 'loading', readonly record: SpeedHistoryRecord }
    | { readonly status: 'failed', readonly record: SpeedHistoryRecord, readonly failure: RankingClientFailure }
    | { readonly status: 'insufficient', readonly record: SpeedHistoryRecord, readonly data: RankCompareData }
    | {
      readonly status: 'ready'
      readonly record: SpeedHistoryRecord
      readonly data: RankCompareData
      readonly downloadTarget: DownloadTarget | null
    }

type ListActivity = 'refresh' | 'more'

export interface RankingListState {
  readonly items: readonly Readonly<RankListItem>[]
  readonly nextCursor: string | null
  readonly updatedAtMs: number | null
  readonly activity: ListActivity | null
  readonly failure: RankingClientFailure | null
}

export interface RankingPageSnapshot {
  readonly list: RankingListState
  readonly comparison: RankingComparisonState
}

interface RankingPageOptions {
  readonly client: Pick<RankingClient, 'list' | 'compare' | 'serverNowMs' | 'getClockOffsetMs'>
  readonly history: Pick<ReturnType<typeof createSpeedHistory>, 'list'>
  readonly catalog: RankingScoreCatalog
  readonly readSessionToken?: () => string | undefined
  readonly includeMineRevision?: boolean
  readonly schedule?: SpeedTestClock['schedule']
}

interface ListRequest {
  sessionToken: string | undefined
  removedIds: Set<string>
}

function mergePage(existing: readonly RankListItem[], page: readonly RankListItem[], removedIds: ReadonlySet<string>): RankListItem[] {
  const seen = new Set(removedIds)
  return [...existing, ...page].filter(({ recordId }) => {
    if (seen.has(recordId)) {
      return false
    }
    seen.add(recordId)
    return true
  })
}

export function createRankingPageState({ client, history, catalog, readSessionToken = () => undefined, includeMineRevision = false, schedule }: RankingPageOptions) {
  const listeners = new Set<(snapshot: RankingPageSnapshot) => void>()
  const publicationStatuses = new Map<string, Exclude<RankingPublicationStatus, { state: 'unpublished' }>>()
  let list: RankingListState = { items: [], nextCursor: null, updatedAtMs: null, activity: null, failure: null }
  let comparison: RankingComparisonState = { status: 'idle' }
  let activeList: ListRequest | undefined
  let listSessionToken: string | undefined
  let comparisonSequence = 0
  let cancelExpiry: (() => void) | undefined

  function sweepExpired(asOfMs = client.serverNowMs()): void {
    const items = list.items.filter(item => item.expiresAtMs > asOfMs)
    if (items.length !== list.items.length) {
      list = { ...list, items }
    }
    if ('record' in comparison && comparison.record.completedAt + RANKING_WINDOW_MS <= asOfMs) {
      comparison = { status: 'empty' }
    }
  }

  function getSnapshot(): RankingPageSnapshot {
    sweepExpired()
    if (readSessionToken() === listSessionToken) {
      return { list, comparison }
    }
    const items = list.items.map(({ mine: _mine, mineRevision: _mineRevision, ...item }) => item)
    return { list: { ...list, items, nextCursor: null }, comparison }
  }

  function scheduleExpiry(onExpiry: () => void): void {
    cancelExpiry?.()
    cancelExpiry = undefined
    if (!listeners.size || !schedule) {
      return
    }
    const firstComparisonExpiry = 'record' in comparison ? comparison.record.completedAt + RANKING_WINDOW_MS : Infinity
    const nextExpiry = list.items.reduce((earliest, item) => Math.min(earliest, item.expiresAtMs), firstComparisonExpiry)
    if (Number.isFinite(nextExpiry)) {
      cancelExpiry = schedule(Math.max(1, Math.min(nextExpiry - client.serverNowMs(), RANKING_WINDOW_MS)), onExpiry)
    }
  }

  function notify(): void {
    const snapshot = getSnapshot()
    scheduleExpiry(notify)
    for (const listener of listeners) {
      listener(snapshot)
    }
  }

  function subscribe(listener: (snapshot: RankingPageSnapshot) => void): () => void {
    const snapshot = getSnapshot()
    listeners.add(listener)
    scheduleExpiry(notify)
    listener(snapshot)
    return () => {
      listeners.delete(listener)
      scheduleExpiry(notify)
    }
  }

  function isCurrent(request: ListRequest): boolean {
    return activeList === request && request.sessionToken === readSessionToken()
  }

  async function loadList(activity: ListActivity): Promise<void> {
    const request: ListRequest = { sessionToken: readSessionToken(), removedIds: new Set() }
    let cursor = activity === 'more' && request.sessionToken === listSessionToken ? list.nextCursor : null
    if (activity === 'more' && (!list.nextCursor || activeList)) {
      return
    }
    if (!cursor) {
      activity = 'refresh'
    }
    sweepExpired()
    const checkedIds = cursor ? list.items.map(item => item.recordId) : []
    activeList = request
    list = { ...list, activity, failure: null }
    notify()
    try {
      const projection = includeMineRevision && request.sessionToken ? { includeMineRevision: true } as const : {}
      const requests = [client.list(cursor ? { ...projection, cursor, checkRecordIds: checkedIds.slice(0, MAX_CHECK_RECORD_IDS) } : projection, request.sessionToken)]
      if (cursor) {
        for (let start = MAX_CHECK_RECORD_IDS; start < checkedIds.length; start += MAX_CHECK_RECORD_IDS) {
          requests.push(client.list({ cursor, limit: 1, checkRecordIds: checkedIds.slice(start, start + MAX_CHECK_RECORD_IDS) }, request.sessionToken))
        }
      }
      let pages = await Promise.all(requests)
      if (!isCurrent(request)) {
        return
      }
      if (cursor && pages.some(page => !page.ok && page.error.code === 'CURSOR_INVALID')) {
        cursor = null
        list = { ...list, activity: 'refresh' }
        notify()
        pages = [await client.list(projection, request.sessionToken)]
        if (!isCurrent(request)) {
          return
        }
      }
      let asOfMs = client.serverNowMs()
      for (const page of pages) {
        if (page.ok) {
          asOfMs = Math.max(asOfMs, page.data.asOfMs)
          for (const id of page.data.unavailableRecordIds) {
            request.removedIds.add(id)
          }
        }
      }
      const [result] = pages
      const failure = result.ok ? pages.find(page => !page.ok) : result
      if (failure) {
        list = { ...list, items: list.items.filter(item => !request.removedIds.has(item.recordId)), failure }
        sweepExpired(asOfMs)
      }
      if (failure || !result.ok) {
        return
      }
      listSessionToken = request.sessionToken
      list = {
        ...list,
        items: mergePage(cursor ? list.items : [], result.data.items, request.removedIds),
        nextCursor: result.data.nextCursor,
        updatedAtMs: cursor ? list.updatedAtMs : result.data.asOfMs,
      }
      sweepExpired(asOfMs)
    }
    finally {
      if (activeList === request) {
        activeList = undefined
        list = { ...list, activity: null }
        notify()
      }
    }
  }

  function latestCandidate(records: readonly SpeedHistoryRecord[], asOfMs: number): ComparisonCandidate | null {
    let latest: ComparisonCandidate | null = null
    for (const record of records) {
      if (!isInRankingWindow(record.completedAt, asOfMs) || (latest && latest.record.completedAt >= record.completedAt)) {
        continue
      }
      const report = toScoreReport(record, catalog)
      if (report) {
        latest = { status: 'candidate', record, report }
      }
    }
    return latest
  }

  function selectComparison(): ComparisonSelection {
    const stored = history.list()
    return stored.status === 'read-failed'
      ? { status: 'history-failed' }
      : latestCandidate(stored.value, client.serverNowMs()) ?? { status: 'empty' }
  }

  async function loadComparison(candidate: ComparisonSelection): Promise<void> {
    const sequence = ++comparisonSequence
    if (candidate.status !== 'candidate') {
      comparison = candidate
      notify()
      return
    }
    const { record, report } = candidate
    comparison = { status: 'loading', record }
    notify()
    const result = await client.compare(report)
    if (sequence !== comparisonSequence) {
      return
    }
    if (!result.ok) {
      comparison = result.error.code === 'SCORE_EXPIRED'
        ? { status: 'empty' }
        : { status: 'failed', record, failure: result }
    }
    else {
      const { data } = result
      comparison = data.downloadPercentile === null
        ? { status: 'insufficient', record, data }
        : { status: 'ready', record, data, downloadTarget: nextDownloadTarget(data.downloadPercentile) }
    }
    notify()
  }

  function applyPublicationStatus(status: RankingPublicationStatus): void {
    if (status.state === 'unpublished') {
      return
    }
    const previous = publicationStatuses.get(status.recordId)
    if (previous && (previous.revision > status.revision || previous.state === 'ended')) {
      return
    }
    publicationStatuses.set(status.recordId, status)
    if (status.state !== 'published' || status.expiresAtMs <= client.serverNowMs()) {
      activeList?.removedIds.add(status.recordId)
      list = { ...list, items: list.items.filter(item => item.recordId !== status.recordId) }
      notify()
    }
  }

  return {
    getSnapshot,
    getWithdrawalSession(item: Readonly<RankListItem>) {
      const token = readSessionToken()
      sweepExpired()
      if (token && token === listSessionToken && item.mine && item.mineRevision !== undefined
        && list.items.some(current => current.recordId === item.recordId
          && current.mineRevision === item.mineRevision && current.expiresAtMs === item.expiresAtMs)) {
        return token
      }
    },
    subscribe,
    async refresh(): Promise<void> {
      const needsClock = client.getClockOffsetMs() === null
      const listRequest = loadList('refresh')
      const selection = selectComparison()
      const sequence = comparisonSequence + 1
      const compareRequest = loadComparison(selection)
      await listRequest
      if (needsClock && client.getClockOffsetMs() !== null && comparisonSequence === sequence) {
        const current = selectComparison()
        const selectedId = selection.status === 'candidate' ? selection.record.id : undefined
        if (current.status !== selection.status || (current.status === 'candidate' && current.record.id !== selectedId)) {
          await loadComparison(current)
          return
        }
      }
      await compareRequest
    },
    refreshList: () => loadList('refresh'),
    loadMore: () => loadList('more'),
    refreshComparison: () => loadComparison(selectComparison()),
    applyPublicationStatus,
  }
}
