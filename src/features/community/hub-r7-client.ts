import type { HubHttpResponse, HubTask } from '../../platform/hub/transport.ts'
import type { DeletePost, FirstPost, RevisionPost } from './hub-r7-actions.ts'
import type { AuthorDetail, Category, PostDetail, WirePage } from './hub-r7-contract.ts'
import type { ActionHeaders, ConfirmedAction } from './hub-r7-ledger.ts'
import type { CommunityResult } from './hub-r7-response.ts'
import type { CommunityHttpRequest, CommunitySession, CommunitySessionPort } from './hub-r7-session.ts'
import { appBase } from '../../platform/hub/transport.ts'
import { deletePostSpec, deleteReplySpec, firstPostSpec, replySpec, revisionPostSpec } from './hub-r7-actions.ts'
import { authorDetail, authorSummary, category, context, draftStatus, integer, page, pathSegment, positive, postDetail, postSummary, record, reply } from './hub-r7-contract.ts'
import { createWriteLedger } from './hub-r7-ledger.ts'
import { decode, fail, ok, sessionTermination } from './hub-r7-response.ts'
import { delivered, freezeJson, sameSession } from './hub-r7-session-utils.ts'

export type { ActionHeaders, ConfirmedAction, WriteOutcome } from './hub-r7-ledger.ts'

const CURSOR_WINDOW = 30 * 60 * 1000
const USER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

type Guard<T> = (value: unknown) => value is T
export interface CommunityOptions {
  readonly origin: string
  readonly app: string
  readonly environment: string
  readonly session?: CommunitySessionPort
  readonly now?: () => number
}
export interface PageQuery {
  readonly cursor?: CommunityCursor
  readonly limit?: number
}
export interface PostQuery extends PageQuery {
  readonly category?: Category
}
export interface CommunityCursor {
  readonly cursor: unique symbol
}
export interface CommunityPage<T> extends Omit<WirePage<T>, 'nextCursor'> {
  readonly nextCursor: CommunityCursor | null
}

export function createHubR7Community(options: CommunityOptions) {
  const base = appBase(options.origin, options.app)
  const port = options.session
  const environment = options.environment
  const enabledPort = base && typeof environment === 'string' && environment.trim()
    && port?.appBase === base && port.environment === environment
    ? port
    : undefined
  const root = `${base}/precision-speed/community`
  const now = options.now ?? Date.now
  const cursors = new WeakMap<object, { session: CommunitySession, path: string, raw: string, asOfMs: number, expiresAt: number }>()
  const authorViews = new WeakMap<AuthorDetail, CommunitySession>()
  const active = new Set<() => void>()
  const listeners = new Set<() => void>()
  let disposed = false
  let transportFailed = false
  function notifyChange() {
    active.forEach(cancel => cancel())
    listeners.forEach(notify => notify())
  }
  const unsubscribe = enabledPort?.onChange(notifyChange)

  function current(): CommunitySession | undefined {
    if (disposed || transportFailed || !enabledPort) {
      return
    }
    const session = enabledPort.current()
    if (!integer(session.generation)) {
      return
    }
    if (session.kind === 'member') {
      if (typeof session.userId === 'string' && session.userId.length === 36 && USER_ID.test(session.userId)) {
        return { kind: 'member', generation: session.generation, userId: session.userId }
      }
      return
    }
    if (session.kind === 'guest' || session.kind === 'unavailable') {
      return { kind: session.kind, generation: session.generation }
    }
  }
  function isCurrent(session: CommunitySession): boolean {
    const latest = current()
    return !!latest && latest.kind !== 'unavailable' && sameSession(latest, session)
  }
  function send<T>(session: CommunitySession, method: CommunityHttpRequest['method'], path: string, statuses: readonly number[], guard: Guard<T>, write?: { readonly action: ActionHeaders, readonly body?: CommunityHttpRequest['body'], readonly headers?: Readonly<Record<string, string>>, readonly submission: boolean }) {
    if (!enabledPort) {
      return delivered(fail('UNAVAILABLE'))
    }
    if (!isCurrent(session)) {
      return delivered(fail('SESSION_CHANGED'))
    }

    const headers: Record<string, string> = { 'Cache-Control': 'no-store' }
    const body = write?.body
    if (write) {
      // 契约已删除客户端动作时间头；动作窗口由服务端时钟与 `receipt_ttl_ms` 决定。
      // 所有写方法都必须带动作键，包括无正文的 DELETE：Hub 的 `remove_post` / `remove_reply`
      // 都先用 `action(&headers)` 取 `Idempotency-Key`，缺它直接 422 invalid_input。
      // 删除另需 `X-Expected-Revision`，但那是额外前置条件，不能代替动作键。
      headers['Idempotency-Key'] = write.action.key
      if (write.headers) {
        Object.assign(headers, write.headers)
      }
    }
    if (body) {
      headers['Content-Type'] = 'application/json'
    }
    const request: CommunityHttpRequest = {
      url: `${root}${path}`,
      method,
      headers,
      ...(body && { body: { ...body } }),
      cache: 'no-store',
      redirect: 'error',
      retries: 0,
      credentials: 'omit',
    }
    let settle!: (value: CommunityResult<{ status: number, data: T }>) => void
    const result = new Promise<CommunityResult<{ status: number, data: T }>>((resolve) => {
      settle = resolve
    })
    let task: HubTask<HubHttpResponse> | undefined
    function finish(value: CommunityResult<{ status: number, data: T }>) {
      if (active.delete(changed)) {
        settle(value)
      }
    }
    function abort(code: 'CANCELLED' | 'SESSION_CHANGED') {
      finish(fail(code))
      try {
        task?.cancel()
      }
      catch {
        transportFailed = true
        notifyChange()
      }
    }
    function changed() {
      abort('SESSION_CHANGED')
    }
    active.add(changed)
    try {
      task = enabledPort.requestOnce(session, request, reason => finish(sessionTermination(reason)))
      if (!active.has(changed)) {
        task.cancel()
      }
      void task.result.then((response) => {
        if (!active.has(changed)) {
          return
        }
        if (!isCurrent(session)) {
          changed()
          return
        }
        finish(response.status === 401 ? fail('PROTOCOL') : decode(response, statuses, guard, write?.submission === true))
      }).catch(() => finish(fail('UNAVAILABLE')))
    }
    catch {
      finish(fail('UNAVAILABLE'))
    }
    return {
      result,
      cancel: () => {
        if (active.has(changed)) {
          abort('CANCELLED')
        }
      },
    }
  }

  function readScope(privateRead: boolean): CommunityResult<CommunitySession> {
    const session = current()
    if (!session || session.kind === 'unavailable') {
      return fail('UNAVAILABLE')
    }
    if (privateRead && session.kind !== 'member') {
      return fail('AUTH_REQUIRED')
    }
    return ok(session)
  }
  function publicMine<T extends { readonly mine?: true }>(item: Guard<T>, session: CommunitySession): Guard<T> {
    return (value): value is T => item(value) && (session.kind === 'member' || value.mine === undefined)
  }
  function get<T>(session: CommunitySession, path: string, guard: Guard<T>): HubTask<CommunityResult<T>> {
    return getProjected(session, path, guard, value => value)
  }
  function getProjected<T, R>(session: CommunitySession, path: string, guard: Guard<T>, project: (value: T) => R): HubTask<CommunityResult<R>> {
    const task = send(session, 'GET', path, [200], guard)
    return {
      result: task.result.then((value) => {
        if (!value.ok) {
          return value
        }
        if (!isCurrent(session)) {
          return fail('SESSION_CHANGED')
        }
        return ok(project(value.value.data))
      }),
      cancel: task.cancel,
    }
  }
  function paged<T>(path: string, query: PageQuery, item: Guard<T>, session: CommunitySession, filter?: string): HubTask<CommunityResult<CommunityPage<T>>> {
    if (!record(query) || !Object.keys(query).every(key => key === 'limit' || key === 'cursor')) {
      return delivered(fail('BAD_REQUEST'))
    }
    const { limit = 20, cursor } = query
    if (!positive(limit) || limit > 50) {
      return delivered(fail('BAD_REQUEST'))
    }
    const queryPath = `${path}?${filter ?? ''}limit=${limit}`
    const before = cursor && typeof cursor === 'object' ? cursors.get(cursor) : undefined
    const pageStart = now()
    if (!integer(pageStart)) {
      return delivered(fail('UNAVAILABLE'))
    }
    if (cursor !== undefined && (!before || before.path !== queryPath || !sameSession(session, before.session) || before.expiresAt <= pageStart)) {
      return delivered(fail('CURSOR_INVALID'))
    }
    const raw = before && pathSegment(before.raw)
    if (before && !raw) {
      return delivered(fail('CURSOR_INVALID'))
    }
    const wirePage = page(item)
    return getProjected(session, `${queryPath}${raw ? `&cursor=${raw}` : ''}`, (value): value is WirePage<T> =>
      wirePage(value) && value.items.length <= limit && (!before || value.asOfMs === before.asOfMs)
      && (value.nextCursor === null || !!pathSegment(value.nextCursor)), ({ items, asOfMs, nextCursor }) => {
      if (nextCursor === null) {
        return { items, asOfMs, nextCursor: null }
      }
      const handle = Object.freeze({}) as CommunityCursor
      cursors.set(handle, { session, path: queryPath, raw: nextCursor, asOfMs, expiresAt: before?.expiresAt ?? pageStart + CURSOR_WINDOW })
      return { items, asOfMs, nextCursor: handle }
    })
  }
  function scoped<T>(privateRead: boolean, run: (session: CommunitySession) => HubTask<CommunityResult<T>>) {
    const scope = readScope(privateRead)
    return scope.ok ? run(scope.value) : delivered(scope)
  }
  function getPost(session: CommunitySession, postId: string) {
    const id = pathSegment(postId)
    const check = publicMine(postDetail, session)
    return id ? get(session, `/posts/${id}`, (value): value is PostDetail => check(value) && value.postId === postId) : delivered(fail('BAD_REQUEST'))
  }
  function getReplies(session: CommunitySession, postId: string, query: PageQuery) {
    const id = pathSegment(postId)
    return id ? paged(`/posts/${id}/replies`, query, publicMine(reply, session), session) : delivered(fail('BAD_REQUEST'))
  }
  function getMyPost(session: CommunitySession, postId: string) {
    const id = pathSegment(postId)
    if (!id) {
      return delivered(fail('BAD_REQUEST'))
    }
    return getProjected(session, `/me/posts/${id}`, (value): value is AuthorDetail => authorDetail(value) && value.postId === postId, (detail) => {
      const view = freezeJson(detail)
      authorViews.set(view, session)
      return view
    })
  }
  function getDraftStatus(session: CommunitySession, draftId: string) {
    const id = pathSegment(draftId)
    return id ? get(session, `/me/drafts/${id}/submission`, draftStatus) : delivered(fail('BAD_REQUEST'))
  }

  const ledger = createWriteLedger({
    current,
    isCurrent,
    now,
    canWrite: () => !!enabledPort && !disposed && !transportFailed,
    send: (session, spec, action) => send(session, spec.method, spec.path, spec.statuses, spec.guard, {
      action,
      ...(spec.body && { body: spec.body }),
      ...(spec.headers && { headers: spec.headers }),
      submission: spec.family === 'submit',
    }),
  })

  function inspectOriginal<T>(handle: ConfirmedAction<T>, query: PageQuery = {}) {
    return scoped(true, (session) => {
      const targets = ledger.targetsFor(handle, session)
      if (!targets) {
        return delivered(fail('SESSION_CHANGED'))
      }
      const { draftId, postId, replyId, family } = targets
      const draft = draftId ? getDraftStatus(session, draftId) : undefined
      const replyAction = family === 'reply' || family === 'deleteReply'
      const author = postId && !replyAction ? getMyPost(session, postId) : undefined
      const parent = postId && replyAction ? getPost(session, postId) : undefined
      const replies = postId && replyAction ? getReplies(session, postId, query) : undefined
      return {
        result: Promise.all([draft?.result, author?.result, parent?.result, replies?.result]).then(([draft, author, parent, replies]) =>
          isCurrent(session) ? ok({ draft, author, parent, replies, replyId }) : fail('SESSION_CHANGED')),
        cancel: () => {
          draft?.cancel()
          author?.cancel()
          parent?.cancel()
          replies?.cancel()
        },
      }
    })
  }

  return {
    current,
    isCurrent,
    isCurrentAuthorDetail: (detail: AuthorDetail) => {
      const session = authorViews.get(detail)
      return !!session && isCurrent(session)
    },
    onSessionChange: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: () => {
      disposed = true
      unsubscribe?.()
      notifyChange()
      listeners.clear()
    },
    list: (query: PostQuery = {}) => scoped(false, (session) => {
      if (!record(query) || !Object.keys(query).every(key => key === 'category' || key === 'cursor' || key === 'limit')
        || (query.category !== undefined && !category(query.category))) {
        return delivered(fail('BAD_REQUEST'))
      }
      const { category: selected, ...pagination } = query
      return paged('/posts', pagination, publicMine(postSummary, session), session, selected ? `category=${selected}&` : undefined)
    }),
    post: (postId: string) => scoped(false, session => getPost(session, postId)),
    replies: (postId: string, query: PageQuery = {}) => scoped(false, session => getReplies(session, postId, query)),
    mine: (query: PageQuery = {}) => scoped(true, session => paged('/me/posts', query, authorSummary, session)),
    myPost: (postId: string) => scoped(true, session => getMyPost(session, postId)),
    draftStatus: (draftId: string) => scoped(true, session => getDraftStatus(session, draftId)),
    context: () => scoped(true, session => get(session, '/me/context', context)),
    prepareFirstPost: (input: FirstPost, action: ActionHeaders) => ledger.prepare(firstPostSpec(input), action),
    prepareRevision: (postId: string, input: RevisionPost, action: ActionHeaders, originalDraftId?: string) => ledger.prepare(revisionPostSpec(postId, input, originalDraftId), action),
    prepareReply: (postId: string, input: { readonly body: string }, action: ActionHeaders) => ledger.prepare(replySpec(postId, input), action),
    prepareDeletePost: (postId: string, input: DeletePost, action: ActionHeaders) => ledger.prepare(deletePostSpec(postId, input), action),
    prepareDeleteReply: (replyId: string, action: ActionHeaders, parentPostId?: string) => ledger.prepare(deleteReplySpec(replyId, parentPostId), action),
    confirm: ledger.confirm,
    discardUnsent: ledger.discardUnsent,
    inspectOriginal,
  }
}

export type HubCommunityClient = ReturnType<typeof createHubR7Community>
