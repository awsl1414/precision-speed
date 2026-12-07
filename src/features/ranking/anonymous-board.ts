import type { BoardFailure, BoardResponse, PublicBoardItem } from './anonymous-board-wire.ts'
import { HUB_REQUEST_TIMEOUT_MS } from '../../platform/wechat/hub-timeout.ts'
import { BOARD_MAX_BYTES, boardOrder, epoch, readBoardResponse } from './anonymous-board-wire.ts'

export type { BoardFailure, BoardResponse, PublicBoardItem } from './anonymous-board-wire.ts'

const MAX_PAGES = 100

export interface BoardRequest {
  readonly url: string
  readonly method: 'GET'
  readonly headers: Readonly<{ 'Accept': 'application/json', 'Cache-Control': 'no-store' }>
  readonly credentials: 'omit'
  readonly redirect: 'error'
  readonly cache: 'no-store'
  readonly maxResponseBytes: number
  readonly timeoutMs: number
}

export type PublicBoardTransport = (request: BoardRequest) => {
  readonly result: Promise<BoardResponse>
  readonly cancel: () => void
}

export interface PublicBoardClock {
  readonly nowMs: () => number
  readonly schedule: (delayMs: number, callback: () => void) => () => void
}

export interface PublicBoardConfig {
  readonly origin: string
  readonly app: string
  readonly maxClockSkewMs: number
  readonly limit?: number
}

export interface PublicBoardSnapshot {
  readonly status: 'unconfigured' | 'idle' | 'loading' | 'empty' | 'ready' | 'expired' | 'stale' | 'failed'
  readonly activity: 'refresh' | 'more' | null
  readonly items: readonly PublicBoardItem[]
  readonly updatedAtMs: number | null
  readonly nextExpiryMs: number | null
  readonly canLoadMore: boolean
  readonly failure: BoardFailure | null
}

type Activity = NonNullable<PublicBoardSnapshot['activity']>
interface ActiveRead {
  readonly activity: Activity
  readonly result: Promise<void>
  readonly stop: () => void
}

export function fixedProductScope(origin: unknown, app: unknown): string | undefined {
  if (typeof origin !== 'string' || origin.length > 267 || typeof app !== 'string' || app.length > 63) {
    return
  }
  const match = /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(origin)
  if (!match || match[0] !== origin || match[1].length > 253 || Number(match[2] ?? '443') > 65535
    || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(app)?.[0] !== app) {
    return
  }
  const labels = match[1].split('.')
  if (labels.length < 2 || !/^[a-z]/.test(labels[labels.length - 1])
    || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return
  }
  return `${origin}/api/v1/apps/${app}/precision-speed`
}

/** 公开榜单端点：`/precision-speed/leaderboard`（产品根后的固定子资源）。 */
export function fixedLeaderboardEndpoint(origin: unknown, app: unknown): string | undefined {
  const root = fixedProductScope(origin, app)
  return root ? `${root}/leaderboard` : undefined
}

/** 匿名比较端点：设计文件把比较从榜单子资源提升为 `/precision-speed/comparisons`。 */
export function fixedComparisonEndpoint(origin: unknown, app: unknown): string | undefined {
  const root = fixedProductScope(origin, app)
  return root ? `${root}/comparisons` : undefined
}

export function createAnonymousBoard({ config, transport, clock }: {
  readonly config?: PublicBoardConfig
  readonly transport?: PublicBoardTransport
  readonly clock: PublicBoardClock
}) {
  const limit = config?.limit ?? 20
  const skew = config?.maxClockSkewMs ?? -1
  const endpoint = config && typeof transport === 'function' && Number.isInteger(limit) && limit >= 1 && limit <= 50
    && Number.isInteger(skew) && skew >= 0 && skew <= 60_000
    ? fixedLeaderboardEndpoint(config.origin, config.app)
    : undefined
  let items: readonly PublicBoardItem[] = []
  let firstAsOf: number | null = null
  let lastAsOf = 0
  let lastClockMs = 0
  let failure: BoardFailure | null = null
  let refreshFailed = false
  let retryAtMs = 0
  let cursor: string | null = null
  let tail: PublicBoardItem | undefined
  const seenCursors = new Set<string>()
  const seenIds = new Set<string>()
  let active: ActiveRead | undefined

  function readClock(): number | undefined {
    try {
      const now = clock.nowMs()
      if (epoch(now) && now >= lastClockMs) {
        lastClockMs = now
        return now
      }
    }
    catch {
      // 时钟不可信时，不能继续证明旧行未过期。
    }
  }

  function clearBoard(): void {
    items = []
    firstAsOf = null
    cursor = null
    tail = undefined
    seenCursors.clear()
    seenIds.clear()
  }

  function visibleAt(now: number): number {
    return Math.max(lastAsOf, now + skew)
  }

  function sweep(): number | undefined {
    const now = readClock()
    if (now === undefined) {
      clearBoard()
      failure = { kind: 'clock' }
      active?.stop()
    }
    else {
      items = items.filter(item => item.expiresAtMs > visibleAt(now))
    }
    return now
  }

  function getSnapshot(): PublicBoardSnapshot {
    const now = endpoint ? sweep() : undefined
    const status = !endpoint
      ? 'unconfigured'
      : failure
        ? items.length ? 'stale' : 'failed'
        : items.length || cursor
          ? 'ready'
          : active
            ? 'loading'
            : firstAsOf === null ? 'idle' : seenIds.size ? 'expired' : 'empty'
    let nextExpiryMs: number | null = null
    for (const item of items) {
      const deadline = item.expiresAtMs - skew
      nextExpiryMs = nextExpiryMs === null ? deadline : Math.min(deadline, nextExpiryMs)
    }
    return {
      status,
      activity: active?.activity ?? null,
      items: items.slice(),
      updatedAtMs: firstAsOf,
      nextExpiryMs,
      canLoadMore: !!cursor && !active && !refreshFailed && now !== undefined && now >= retryAtMs,
      failure: failure ? { ...failure } : null,
    }
  }

  function start(activity: Activity): Promise<void> {
    if (!endpoint || !transport) {
      return Promise.resolve()
    }
    const now = sweep()
    if (now === undefined || now < retryAtMs) {
      return Promise.resolve()
    }
    if (active) {
      if (activity === 'more' || active.activity === 'refresh') {
        return active.result
      }
      active.stop()
    }
    const from = activity === 'more' ? cursor : null
    if (activity === 'more' && (!from || refreshFailed)) {
      return Promise.resolve()
    }
    const url = `${endpoint}?limit=${limit}${from ? `&cursor=${encodeURIComponent(from)}` : ''}`
    const request: BoardRequest = Object.freeze({
      url,
      method: 'GET',
      headers: Object.freeze({ 'Accept': 'application/json', 'Cache-Control': 'no-store' }),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      maxResponseBytes: BOARD_MAX_BYTES,
      timeoutMs: HUB_REQUEST_TIMEOUT_MS,
    })
    const earliestAsOf = now - skew
    const deadline = now + HUB_REQUEST_TIMEOUT_MS
    let resolve!: () => void
    const result = new Promise<void>((done) => {
      resolve = done
    })
    let cancelTimer: (() => void) | undefined
    let cancelRequest: (() => void) | undefined
    let read: ActiveRead

    function cleanup(clean?: () => void): void {
      try {
        clean?.()
      }
      catch {
        // 撤销句柄失败不应让已失效请求重新获得提交权。
      }
    }

    function finish(issue?: BoardFailure, abort = false): void {
      if (active !== read) {
        return
      }
      active = undefined
      if (issue) {
        failure = issue
        refreshFailed ||= activity === 'refresh'
      }
      cleanup(cancelTimer)
      if (abort) {
        cleanup(cancelRequest)
      }
      resolve()
    }

    function receive(response: BoardResponse): void {
      if (active !== read) {
        return
      }
      const receivedAt = sweep()
      if (receivedAt === undefined) {
        return
      }
      if (receivedAt >= deadline) {
        finish({ kind: 'timeout' }, true)
        return
      }
      const page = readBoardResponse(response, request, limit, Math.max(lastAsOf, earliestAsOf), receivedAt, skew)
      const commitAt = sweep()
      if (commitAt === undefined) {
        return
      }
      if (commitAt >= deadline) {
        finish({ kind: 'timeout' }, true)
        return
      }
      if ('kind' in page) {
        if (page.kind === 'rate-limited') {
          retryAtMs = page.retryAtMs
        }
        if (from && page.kind === 'server' && (page.status === 400 || page.status === 422)) {
          cursor = null
        }
        finish(page)
        return
      }
      const next = page.nextCursor
      if (from && next !== null && seenCursors.has(next)) {
        finish({ kind: 'protocol' })
        return
      }
      const ids = new Set<string>()
      const incoming = page.items.filter((item) => {
        if (ids.has(item.publicationId) || (from && seenIds.has(item.publicationId))) {
          return false
        }
        ids.add(item.publicationId)
        return true
      })
      if (from && tail && incoming.length && boardOrder(tail, incoming[0]) >= 0) {
        finish({ kind: 'protocol' })
        return
      }
      if (!from) {
        clearBoard()
        firstAsOf = page.asOfMs
      }
      lastAsOf = page.asOfMs
      for (const id of ids) {
        seenIds.add(id)
      }
      tail = incoming[incoming.length - 1] ?? tail
      if (next !== null) {
        seenCursors.add(next)
      }
      cursor = seenCursors.size < MAX_PAGES ? next : null
      items = [...items, ...incoming].filter(item => item.expiresAtMs > visibleAt(commitAt))
      failure = null
      refreshFailed = false
      finish()
    }

    read = { activity, result, stop: () => finish(undefined, true) }
    active = read
    try {
      cancelTimer = clock.schedule(HUB_REQUEST_TIMEOUT_MS, () => finish({ kind: 'timeout' }, true))
      if (active !== read) {
        cleanup(cancelTimer)
        return result
      }
      const operation = transport(request)
      cancelRequest = () => operation.cancel()
      if (active !== read) {
        cleanup(cancelRequest)
      }
      void operation.result.then((response) => {
        try {
          receive(response)
        }
        catch {
          finish({ kind: 'protocol' }, true)
        }
      }, () => finish({ kind: 'network' }))
    }
    catch {
      finish({ kind: 'network' }, true)
    }
    return result
  }

  return {
    getSnapshot,
    refresh: () => start('refresh'),
    loadMore: () => start('more'),
    cancel: () => active?.stop(),
  }
}
