import type { PublicBoardClock, PublicBoardTransport } from './anonymous-board.ts'
import type { ComparisonTransport, ReadComparisonEvidence } from './anonymous-comparison.ts'
import { createAnonymousBoard, fixedComparisonEndpoint, fixedLeaderboardEndpoint } from './anonymous-board.ts'
import { createAnonymousComparison } from './anonymous-comparison.ts'

type HistoryReader = Parameters<typeof createAnonymousComparison>[0]['readHistory']

interface RankingPageInputs {
  readonly origin: unknown
  readonly app: unknown
  readonly clock: PublicBoardClock
  readonly readHistory: HistoryReader
  readonly trusted?: {
    readonly maxClockSkewMs: number
    readonly board?: PublicBoardTransport
    readonly comparison?: {
      readonly transport: ComparisonTransport
      readonly readEvidence: ReadComparisonEvidence
      readonly createActionKey: () => string | undefined
    }
  }
}

export function composeAnonymousRankingPage({ origin, app, clock, readHistory, trusted }: RankingPageInputs) {
  const skew = trusted?.maxClockSkewMs ?? 0
  const endpoint = Number.isInteger(skew) && skew >= 0 && skew <= 60_000 ? fixedLeaderboardEndpoint(origin, app) : undefined
  // 比较不再是榜单子资源：设计文件把它提升为 `/precision-speed/comparisons`。
  const comparisonEndpoint = Number.isInteger(skew) && skew >= 0 && skew <= 60_000 ? fixedComparisonEndpoint(origin, app) : undefined
  const scope = endpoint && typeof origin === 'string' && typeof app === 'string' ? Object.freeze({ origin, app }) : undefined
  const board = createAnonymousBoard({
    clock,
    config: scope ? { ...scope, maxClockSkewMs: skew } : undefined,
    transport: trusted?.board,
  })
  const comparison = createAnonymousComparison({
    endpoint: comparisonEndpoint,
    clock,
    skew: comparisonEndpoint ? skew : 0,
    readHistory,
    readEvidence: scope ? record => trusted?.comparison?.readEvidence(record, scope) : undefined,
    transport: trusted?.comparison?.transport,
    createActionKey: trusted?.comparison?.createActionKey,
  })
  let listener: ((state: ReturnType<typeof getSnapshot>) => void) | undefined
  let wake: (() => void) | undefined
  let view = 0
  let failedAction: 'refresh' | 'more' = 'refresh'
  let boardRequest = 0
  let confirmation: (() => Promise<void>) | undefined

  function getSnapshot() {
    return { board: board.getSnapshot(), comparison: comparison.getSnapshot(), failedAction, confirming: !!confirmation }
  }

  function publish() {
    wake?.()
    wake = undefined
    if (!listener) {
      return
    }
    let state = getSnapshot()
    if (confirmation && !state.comparison.canSend) {
      confirmation = undefined
      state = { ...state, confirming: false }
    }
    const now = clock.nowMs()
    const retryAtMs = state.board.failure?.kind === 'rate-limited' ? state.board.failure.retryAtMs : null
    const deadlines = [state.board.nextExpiryMs, state.comparison.nextExpiryMs, state.comparison.retryAtMs, retryAtMs]
      .filter((deadline): deadline is number => deadline !== null && deadline > now)
    if (deadlines.length) {
      const visibleView = view
      wake = clock.schedule(Math.min(2_147_483_647, Math.min(...deadlines) - now), () => {
        if (visibleView === view) {
          publish()
        }
      })
    }
    listener(state)
  }

  async function load(action: 'refresh' | 'more') {
    const previous = board.getSnapshot()
    if (!listener || previous.activity === 'refresh' || (action === 'more' && !previous.canLoadMore)) {
      return
    }
    const visibleView = view
    const request = ++boardRequest
    const pending = action === 'refresh' ? board.refresh() : board.loadMore()
    if (board.getSnapshot().activity === action) {
      failedAction = action
    }
    publish()
    await pending
    if (visibleView === view && request === boardRequest) {
      publish()
    }
  }

  function hide() {
    view++
    listener = undefined
    confirmation = undefined
    wake?.()
    wake = undefined
    board.cancel()
    comparison.cancel()
  }

  function show(receive: NonNullable<typeof listener>) {
    hide()
    listener = receive
    void load('refresh')
  }

  function openComparison() {
    if (listener && !confirmation) {
      confirmation = comparison.prepareSend()
      publish()
    }
  }

  function closeComparison() {
    confirmation = undefined
    publish()
  }

  async function confirmComparison() {
    if (!listener || !confirmation) {
      return
    }
    const send = confirmation
    const visibleView = view
    confirmation = undefined
    const pending = send()
    publish()
    await pending
    if (visibleView === view) {
      publish()
    }
  }

  /**
   * 重新读取本机历史并重算对比资格。读取失败或本机成绩刚写入时，页面据此给出
   * 「重试对比」；publish 会重新走一次快照的 inspect，不会复用旧结果。
   */
  function retryComparison() {
    if (listener) {
      publish()
    }
  }

  return { getSnapshot, show, hide, load, openComparison, closeComparison, confirmComparison, retryComparison }
}
