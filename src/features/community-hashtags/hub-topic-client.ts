import type { HubHttpRequest, HubHttpResponse, HubTask } from '../../platform/hub/transport.ts'
import type { PostSummary } from '../community/hub-r7-contract.ts'
import type { CommunityResult } from '../community/hub-r7-response.ts'
import type { CommunitySession, CommunitySessionPort } from '../community/hub-r7-session.ts'
import type { HubTopicSearchResult, WireTopicPage } from './hub-topic-contract.ts'
import { appBase } from '../../platform/hub/transport.ts'
import { integer, pathSegment, positive, record } from '../community/hub-r7-contract.ts'
import { decode, fail, ok, sessionTermination } from '../community/hub-r7-response.ts'
import { delivered, freezeJson, sameSession } from '../community/hub-r7-session-utils.ts'
import { searchResult, topicPage, validSearchQuery } from './hub-topic-contract.ts'

const cursorWindowMs = 30 * 60 * 1000
const userIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
type Guard<T> = (value: unknown) => value is T

type TopicGet = Omit<HubHttpRequest, 'method' | 'body' | 'headers'> & {
  readonly method: 'GET'
  readonly headers: { readonly 'Cache-Control': 'no-store' }
}

export interface AnonymousTopicPort {
  readonly appBase: string
  readonly environment: string
  readonly requestOnce: (request: TopicGet) => HubTask<HubHttpResponse>
}

export interface HubTopicOptions {
  readonly origin: string
  readonly app: string
  readonly environment: string
  readonly anonymous?: AnonymousTopicPort
  readonly session?: CommunitySessionPort
  readonly postSummary: Guard<PostSummary>
  readonly now?: () => number
}

export interface HubTopicSearchQuery {
  readonly query?: string
  readonly limit?: number
}

export interface HubTopicCursor {
  readonly topicCursor: unique symbol
}

export interface HubTopicPostsQuery {
  readonly limit?: number
  readonly cursor?: HubTopicCursor
}

export interface HubTopicPage extends Omit<WireTopicPage, 'nextCursor'> {
  readonly nextCursor: HubTopicCursor | null
}

export interface HubTopicReadTask extends HubTask<CommunityResult<HubTopicPage>> {
  readonly terminated?: (result: CommunityResult<HubTopicPage>) => boolean
}

type ReadFailure = 'CANCELLED' | 'SESSION_CHANGED' | 'UNAVAILABLE'
type Pending = Set<(reason: ReadFailure) => void>
interface CursorScope {
  readonly scope: CommunitySession
  readonly path: string
  readonly encoded: string
  readonly previous: CursorScope | undefined
  readonly asOfMs: number
  readonly expiresAt: number
}

export function createHubTopicClient(options: HubTopicOptions) {
  const base = appBase(options.origin, options.app)
  const { environment, postSummary, now = Date.now } = options
  const root = base ? `${base}/precision-speed/community` : undefined
  function bound(port: Pick<CommunitySessionPort, 'appBase' | 'environment'> | undefined) {
    return Boolean(base) && typeof environment === 'string' && environment !== '' && environment === environment.trim()
      && port !== undefined && port.appBase === base && port.environment === environment
  }
  const anonymous = bound(options.anonymous) ? options.anonymous : undefined
  let session = bound(options.session) && typeof postSummary === 'function' ? options.session : undefined
  const searchPending: Pending = new Set()
  const postPending: Pending = new Set()
  const listeners = new Set<() => void>()
  let cursors = new WeakMap<object, CursorScope>()
  let epoch = 0
  let disposed = false
  let searchFailed = false
  let postFailed = false
  let unsubscribe: (() => void) | undefined

  function sessionChanged() {
    epoch++
    cursors = new WeakMap()
    const pending = [...postPending]
    pending.forEach(abort => abort('SESSION_CHANGED'))
    listeners.forEach((listener) => {
      try {
        listener()
      }
      catch { /* 一个视图抛错不能阻断其他视图清理旧会话数据。 */ }
    })
  }

  try {
    unsubscribe = session?.onChange(sessionChanged)
  }
  catch {
    session = undefined
  }

  function current(): CommunitySession | undefined {
    if (disposed || postFailed || !session || !bound(session)) {
      return
    }
    try {
      const value = session.current()
      if (!record(value) || !integer(value.generation)) {
        return
      }
      const { generation, kind } = value
      if (kind === 'guest' || kind === 'unavailable') {
        return { generation, kind }
      }
      if (kind === 'member' && typeof value.userId === 'string' && value.userId.length === 36 && userIdPattern.test(value.userId)) {
        return { generation, kind, userId: value.userId }
      }
    }
    catch {
      return undefined
    }
  }

  function isCurrent(scope: CommunitySession) {
    const latest = current()
    return latest !== undefined && latest.kind !== 'unavailable' && sameSession(latest, scope)
  }

  function send<R>(
    pending: Pending,
    path: string,
    start: (request: TopicGet, finish: (value: CommunityResult<R>) => void) => HubTask<HubHttpResponse>,
    fence: () => ReadFailure | undefined,
    receive: (response: HubHttpResponse) => CommunityResult<R>,
  ): HubTask<CommunityResult<R>> {
    const beforeSend = fence()
    if (!root || beforeSend) {
      return delivered(fail(beforeSend ?? 'UNAVAILABLE'))
    }
    const request: TopicGet = {
      url: `${root}${path}`,
      method: 'GET',
      headers: { 'Cache-Control': 'no-store' },
      cache: 'no-store',
      redirect: 'error',
      retries: 0,
      credentials: 'omit',
    }
    let resolve!: (value: CommunityResult<R>) => void
    const result = new Promise<CommunityResult<R>>((settle) => {
      resolve = settle
    })
    let native: HubTask<HubHttpResponse> | undefined
    function finish(stop: (reason: ReadFailure) => void, value: CommunityResult<R>) {
      if (pending.delete(stop)) {
        resolve(value)
      }
    }
    function cancelNative() {
      try {
        native?.cancel()
      }
      catch {
        if (pending === searchPending) {
          searchFailed = true
          pending.forEach(stop => stop('UNAVAILABLE'))
        }
        else if (!postFailed) {
          postFailed = true
          sessionChanged()
        }
      }
    }
    function abort(reason: ReadFailure) {
      if (!pending.has(abort)) {
        return
      }
      finish(abort, fail(reason))
      cancelNative()
    }
    const settle = (value: CommunityResult<R>) => finish(abort, value)
    pending.add(abort)
    try {
      native = start(request, settle)
      if (!pending.has(abort)) {
        cancelNative()
      }
      void native.result.then((response) => {
        if (!pending.has(abort)) {
          return
        }
        const reason = fence()
        settle(reason ? fail(reason) : receive(response))
      }).catch(() => settle(fail(fence() ?? 'UNAVAILABLE')))
    }
    catch {
      settle(fail(fence() ?? 'UNAVAILABLE'))
    }
    return { result, cancel: () => abort('CANCELLED') }
  }

  function searchTopics(input: HubTopicSearchQuery = {}): HubTask<CommunityResult<HubTopicSearchResult>> {
    const port = anonymous
    if (!port || searchFailed || disposed || !bound(port)) {
      return delivered(fail('UNAVAILABLE'))
    }
    if (!record(input) || !Object.keys(input).every(key => key === 'query' || key === 'limit')) {
      return delivered(fail('BAD_REQUEST'))
    }
    const { query, limit = 20 } = input
    if (!positive(limit) || limit > 20 || (query !== undefined && !validSearchQuery(query))) {
      return delivered(fail('BAD_REQUEST'))
    }
    const guard = searchResult(limit)
    const path = `/topics?${query === undefined ? '' : `query=${encodeURIComponent(query)}&`}limit=${limit}`
    return send(searchPending, path, request => port.requestOnce(request), () => disposed || searchFailed || !bound(port) ? 'UNAVAILABLE' : undefined, (response) => {
      const result = decode(response, [200], guard, false)
      return result.ok ? ok(freezeJson(result.value.data)) : result
    })
  }

  function topicPosts(topicId: string, query: HubTopicPostsQuery = {}): HubTopicReadTask {
    const port = session
    const generation = epoch
    const scope = current()
    if (!port || !scope || scope.kind === 'unavailable') {
      return delivered(fail('UNAVAILABLE'))
    }
    const id = pathSegment(topicId)
    if (!id || !record(query) || !Object.keys(query).every(key => key === 'limit' || key === 'cursor')) {
      return delivered(fail('BAD_REQUEST'))
    }
    const { limit = 20, cursor } = query
    if (!positive(limit) || limit > 50) {
      return delivered(fail('BAD_REQUEST'))
    }
    const path = `/topics/${id}/posts?limit=${limit}`
    const before = cursor && typeof cursor === 'object' ? cursors.get(cursor) : undefined
    const startedAt = now()
    if (!integer(startedAt) || !integer(startedAt + cursorWindowMs)) {
      return delivered(fail('UNAVAILABLE'))
    }
    if (cursor !== undefined && (!before || before.path !== path || !sameSession(before.scope, scope) || before.expiresAt <= startedAt)) {
      return delivered(fail('CURSOR_INVALID'))
    }
    const guard = topicPage(postSummary, scope.kind === 'member')
    const pageGuard: Guard<WireTopicPage> = (value): value is WireTopicPage => guard(value)
      && value.topic.topicId === topicId && value.items.length <= limit && (!before || value.asOfMs === before.asOfMs)
    const fence = (): ReadFailure | undefined => generation !== epoch || !isCurrent(scope) ? 'SESSION_CHANGED' : undefined
    let termination: CommunityResult<HubTopicPage> | undefined
    const start = (request: TopicGet, finish: (result: CommunityResult<HubTopicPage>) => void) => port.requestOnce(scope, request, (reason) => {
      termination = sessionTermination(reason)
      finish(termination)
    })
    const task = send<HubTopicPage>(postPending, `${path}${before ? `&cursor=${before.encoded}` : ''}`, start, fence, (response) => {
      if (response.status === 401) {
        return fail('PROTOCOL')
      }
      const result = decode(response, [200], pageGuard, false)
      if (!result.ok) {
        if (cursor && result.error.code === 'CURSOR_INVALID') {
          cursors.delete(cursor)
        }
        return result
      }
      const { topic, items, asOfMs, nextCursor } = result.value.data
      const handle = nextCursor !== null ? Object.freeze({}) as HubTopicCursor : null
      if (handle && nextCursor !== null) {
        const encoded = encodeURIComponent(nextCursor)
        for (let prior = before; prior; prior = prior.previous) {
          if (prior.encoded === encoded) {
            return fail('PROTOCOL')
          }
        }
        cursors.set(handle, {
          scope,
          path,
          asOfMs,
          encoded,
          previous: before,
          expiresAt: before?.expiresAt ?? startedAt + cursorWindowMs,
        })
      }
      return ok(freezeJson({ topic, items, asOfMs, nextCursor: handle }))
    })
    return {
      cancel: task.cancel,
      result: task.result.then(result => result !== termination && fence() && (result.ok || result.error.code !== 'CANCELLED') ? fail('SESSION_CHANGED') : result),
      terminated: result => result === termination,
    }
  }

  return {
    searchTopics,
    topicPosts,
    current,
    isCurrent,
    onSessionChange(listener: () => void) {
      if (!disposed) {
        listeners.add(listener)
      }
      return () => {
        listeners.delete(listener)
      }
    },
    dispose() {
      if (disposed) {
        return
      }
      disposed = true
      searchPending.forEach(abort => abort('CANCELLED'))
      sessionChanged()
      listeners.clear()
      unsubscribe?.()
    },
  }
}
