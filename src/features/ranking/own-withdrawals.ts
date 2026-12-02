import type { HubTask } from '../../platform/hub/transport.ts'
import type { OwnPublicationChange, OwnResultReceipt, OwnResultsFailure, OwnResultsPage, OwnResultsResult } from '../history/hub-results-contract.ts'
import type { PendingReceipt, WithdrawReview } from '../history/publication.ts'
import type { WithdrawalStage } from './state-copy.ts'
import { withdrawalNotices } from './state-copy.ts'

// 排行列表按公开标识把本人记录接到公开行上。公开标识由 Hub 私存投影给出，
// 页面不自行推断“这条看起来像我的”，也不因为昵称或时间相邻就认领。
export interface RankingOwnRow {
  readonly publicationId: string
  readonly resultId: string
}

export interface RankingWithdrawalPreview {
  readonly nodeLabel: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

// 阶段类型与文案都由 `state-copy.ts` 统一维护；状态机只决定当前处于哪个阶段。
export type RankingWithdrawalStage = WithdrawalStage

export interface RankingWithdrawalSnapshot {
  readonly status: 'unavailable' | 'idle' | 'loading' | 'ready' | 'failed'
  readonly rows: readonly RankingOwnRow[]
  readonly stage: RankingWithdrawalStage
  readonly publicationId: string | null
  readonly preview: RankingWithdrawalPreview | null
  readonly notice: string
  /** 已确认撤回的公开标识：公开列表尚未刷新前先从本页移除，避免显示已撤回的行。 */
  readonly withdrawn: readonly string[]
}

type Task<T> = HubTask<T>

export interface RankingWithdrawalPorts {
  readonly results: {
    readonly available: () => boolean
    readonly list: (input?: { readonly limit?: number }) => Task<OwnResultsResult<OwnResultsPage>>
    readonly onChange: (listener: () => void) => () => void
  }
  readonly flows: {
    readonly prepareWithdraw: (resultId: string) => Task<OwnResultsResult<WithdrawReview>>
    readonly withdraw: (review: WithdrawReview) => Task<OwnResultsResult<OwnPublicationChange>>
    readonly pendingReceipt: (resultId: string) => PendingReceipt | undefined
    readonly checkReceipt: (resultId: string) => Task<OwnResultsResult<OwnResultReceipt>>
  }
  readonly now?: () => number
}

const PAGE_LIMIT = 20

function publishedRows(page: OwnResultsPage): RankingOwnRow[] {
  const rows: RankingOwnRow[] = []
  for (const item of page.items) {
    const { publication } = item
    if (publication.state === 'published' && publication.publicationId !== null) {
      rows.push({ publicationId: publication.publicationId, resultId: item.resultId })
    }
  }
  return rows
}

// 撤回失败后是否仍有原动作可核对。未决不是失败，也不是已撤回。
function unresolved(ports: RankingWithdrawalPorts, resultId: string): boolean {
  return ports.flows.pendingReceipt(resultId) !== undefined
}

export function createRankingWithdrawals(ports: RankingWithdrawalPorts) {
  const listeners = new Set<(snapshot: RankingWithdrawalSnapshot) => void>()
  let status: RankingWithdrawalSnapshot['status'] = 'idle'
  let rows: readonly RankingOwnRow[] = []
  let stage: RankingWithdrawalStage = 'idle'
  let publicationId: string | null = null
  let preview: RankingWithdrawalPreview | null = null
  let notice = ''
  let withdrawn: readonly string[] = []
  let review: WithdrawReview | null = null
  let resultId: string | null = null
  let sequence = 0
  let activeRead: Task<unknown> | undefined
  let unsubscribed = false

  function snapshot(): RankingWithdrawalSnapshot {
    return { status, rows, stage, publicationId, preview, notice, withdrawn }
  }

  function notify(): void {
    const value = snapshot()
    for (const listener of [...listeners]) {
      listener(value)
    }
  }

  function reset(): void {
    sequence++
    activeRead?.cancel()
    activeRead = undefined
    status = 'idle'
    rows = []
    withdrawn = []
    stage = 'idle'
    publicationId = null
    preview = null
    notice = ''
    review = null
    resultId = null
    notify()
  }

  async function refresh(): Promise<void> {
    const current = ++sequence
    if (!ports.results.available()) {
      status = 'unavailable'
      rows = []
      withdrawn = []
      notify()
      return
    }
    status = 'loading'
    notify()
    const task = ports.results.list({ limit: PAGE_LIMIT })
    activeRead = task
    const result = await task.result
    activeRead = undefined
    if (current !== sequence) {
      return
    }
    if (!result.ok) {
      status = 'failed'
      notify()
      return
    }
    rows = publishedRows(result.value)
    // 已撤回标识不在刷新时清除：公开列表的刷新可能晚于本人记录，
    // 提前清除会让已撤回的行短暂回到列表。公开标识按版次唯一，保留不会误伤新记录。
    status = 'ready'
    notify()
  }

  function open(nextPublicationId: string, nextPreview: RankingWithdrawalPreview): void {
    const row = rows.find(candidate => candidate.publicationId === nextPublicationId)
    if (!row || (stage !== 'idle' && stage !== 'changed' && stage !== 'unresolved')) {
      return
    }
    const current = ++sequence
    publicationId = nextPublicationId
    resultId = row.resultId
    preview = nextPreview
    notice = ''
    stage = 'busy'
    notify()
    void ports.flows.prepareWithdraw(row.resultId).result.then((prepared) => {
      if (current !== sequence) {
        return
      }
      if (!prepared.ok) {
        stage = 'idle'
        publicationId = null
        preview = null
        review = null
        notice = prepared.error.code === 'INVALID'
          ? withdrawalNotices.invalid
          : withdrawalNotices.failed
        notify()
        return
      }
      review = prepared.value
      // 预览与确认是两种事实：拿到原审阅对象后才允许确认。
      stage = 'confirm'
      notify()
    })
  }

  function close(): void {
    sequence++
    stage = 'idle'
    publicationId = null
    preview = null
    review = null
    notice = ''
    notify()
  }

  function fail(code: OwnResultsFailure['code']): void {
    stage = 'idle'
    publicationId = null
    preview = null
    review = null
    if (code === 'CONFLICT') {
      stage = 'changed'
      notice = ''
      notify()
      return
    }
    if (code === 'INVALID') {
      notice = withdrawalNotices.invalid
    }
    else if (code === 'AUTH_REQUIRED' || code === 'SESSION_CHANGED') {
      notice = withdrawalNotices.session
    }
    else {
      notice = withdrawalNotices.failed
    }
    notify()
  }

  async function confirm(): Promise<void> {
    if (stage !== 'confirm' || !review || !resultId) {
      return
    }
    const current = ++sequence
    const target = review
    const targetId = resultId
    const targetPublication = publicationId
    stage = 'busy'
    notify()
    const result = await ports.flows.withdraw(target).result
    if (current !== sequence) {
      return
    }
    if (!result.ok) {
      if (unresolved(ports, targetId)) {
        stage = 'unresolved'
        review = null
        notice = ''
        notify()
        return
      }
      fail(result.error.code)
      return
    }
    // 撤回是本地隐藏 + 远端事实两条：先隐藏，再由页面刷新公开列表。
    if (targetPublication) {
      withdrawn = [...withdrawn, targetPublication]
    }
    rows = rows.filter(row => row.resultId !== targetId)
    stage = 'idle'
    publicationId = null
    preview = null
    review = null
    notice = ''
    notify()
    await refresh()
  }

  async function retryCheck(): Promise<void> {
    if (stage !== 'unresolved' || !resultId) {
      return
    }
    const current = ++sequence
    const targetId = resultId
    const targetPublication = publicationId
    stage = 'busy'
    notify()
    const result = await ports.flows.checkReceipt(targetId).result
    if (current !== sequence) {
      return
    }
    if (!result.ok) {
      stage = 'unresolved'
      notice = withdrawalNotices.checkFailed
      notify()
      return
    }
    if (result.value.outcome === 'unresolved') {
      stage = 'unresolved'
      notice = withdrawalNotices.unresolved
      notify()
      return
    }
    if (targetPublication) {
      withdrawn = [...withdrawn, targetPublication]
    }
    rows = rows.filter(row => row.resultId !== targetId)
    stage = 'idle'
    publicationId = null
    preview = null
    review = null
    notice = ''
    notify()
    await refresh()
  }

  function dismissChanged(): void {
    if (stage !== 'changed') {
      return
    }
    close()
  }

  const unsubscribeSession = ports.results.onChange(() => {
    if (!unsubscribed) {
      reset()
      void refresh()
    }
  })

  return {
    getSnapshot: snapshot,
    subscribe(listener: (value: RankingWithdrawalSnapshot) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ownResultFor(publicationIdOfRow: string): string | undefined {
      return rows.find(row => row.publicationId === publicationIdOfRow)?.resultId
    },
    refresh,
    open,
    close,
    confirm,
    retryCheck,
    dismissChanged,
    reset,
    dispose(): void {
      unsubscribed = true
      sequence++
      activeRead?.cancel()
      unsubscribeSession()
      listeners.clear()
    },
  }
}

export type RankingWithdrawals = ReturnType<typeof createRankingWithdrawals>
