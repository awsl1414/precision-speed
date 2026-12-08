import type { HubCommunityBinding, HubCommunityPort, HubSessionSnapshot } from './community-port.ts'
import type { Credential, HubResult } from './protocol.ts'
import type { HubResultsPort, HubScopedResultsBinding } from './results-port.ts'
import type { HubHttpResponse, HubSessionHost, HubTask, SessionCall } from './transport.ts'
import { scopedRequest, validCommunityPrefix } from './community-port.ts'
import { isCanonicalIdempotencyKey } from './contract.ts'
import { fail, isUnauthorized, ok, readCredential, readResponse, readUser, validCode } from './protocol.ts'
import { scopedResultsRequest, validResultsPrefix } from './results-port.ts'
import { appBase, sessionRequest } from './transport.ts'

export type { HubCommunityBinding, HubCommunityPort, HubCommunityTermination, HubSessionSnapshot } from './community-port.ts'
export type { HubFailure, HubResult } from './protocol.ts'
export type { HubResultsPort, HubResultsRequest, HubScopedResultsBinding } from './results-port.ts'
export type { HubHttpRequest, HubHttpResponse, HubSessionHost, HubTask } from './transport.ts'

export interface HubUser {
  readonly userId: string
}

export interface HubIdentityConfirmation {
  readonly previousUserId: string
  readonly nextUserId: string
}

export type HubLoginResult
  = | { readonly kind: 'signed-in', readonly user: HubUser }
    | { readonly kind: 'confirm-identity', readonly confirmation: HubIdentityConfirmation }

export interface HubSessionClient {
  readonly loginFromIntent: () => HubTask<HubResult<HubLoginResult>>
  readonly confirmIdentity: (confirmation: HubIdentityConfirmation) => HubResult<HubUser>
  readonly getMe: () => HubTask<HubResult<HubUser>>
  readonly revokeCurrent: () => HubTask<HubResult<void>>
  readonly invalidate: () => void
  readonly community: HubCommunityPort | undefined
  readonly results: HubResultsPort | undefined
  readonly confirmGuest: () => GuestConfirmation
}

/**
 * 游客确认失败的原因。只覆盖「功能不可用」与「已经是目标状态」两类：
 * 拒绝的原因必须能到达用户，否则成绩会静默只存本机，页面只剩一句「没有保存回执」。
 */
export type GuestConfirmationFailure = 'no-community' | 'unavailable' | 'already-set'

/**
 * 游客确认结果。`already-set` 不是错误：快照已经是成员或游客，调用方按当前状态继续即可，
 * 因此它与「功能不可用」分开，调用方不需要再读一次快照才知道发生了什么。
 */
export type GuestConfirmation
  = | { readonly ok: true }
    | { readonly ok: false, readonly reason: GuestConfirmationFailure }

/**
 * 创建会话是设计文件里「必须带 `Idempotency-Key`」的 POST。键必须来自宿主安全随机源，
 * 因此调用方注入一个异步取键函数；返回 `undefined` 表示暂时没有可用键，登录据此判不可用。
 */
export interface HubSessionKeys {
  readonly create: () => Promise<string | undefined>
}

/** 游客令牌只允许无结构的不透明串：无空白、无控制符、无头注入字符。 */
const GUEST_TOKEN = /^[\w-]{1,1024}$/
const submittedCodes = new Set<string>()
const MAX_SUBMITTED_CODES = 4096
let lastGeneration = 0

function nextGeneration(): number | undefined {
  if (lastGeneration < Number.MAX_SAFE_INTEGER) {
    return ++lastGeneration
  }
}

function delivered<T>(result: HubResult<T>): HubTask<HubResult<T>> {
  return { result: Promise.resolve(result), cancel: () => {} }
}

export function createHubSessionClient(
  target: { readonly origin: unknown, readonly app: unknown },
  host?: HubSessionHost,
  now: () => number = Date.now,
  binding?: HubCommunityBinding,
  resultsBinding?: HubScopedResultsBinding,
  sessionKeys?: HubSessionKeys,
): HubSessionClient {
  const base = appBase(target.origin, target.app)
  const environment = binding?.environment
  const pathPrefix = binding?.pathPrefix
  const access = binding?.access
  const requiresAction = binding?.requiresAction
  const requiresRevision = binding?.requiresRevision
  const resultsPrefix = resultsBinding?.pathPrefix
  const resultsAccess = resultsBinding?.access
  const requestOnce = host?.requestOnce
  const requestLoginCode = host?.requestLoginCode
  let available = Boolean(base) && typeof requestOnce === 'function' && typeof requestLoginCode === 'function'
  let current: Credential | undefined
  let previousUserId: string | undefined
  let pending: { readonly confirmation: HubIdentityConfirmation, readonly credential: Credential } | undefined
  const active = new Set<() => void>()
  const listeners = new Set<() => void>()
  let snapshot: HubSessionSnapshot = Object.freeze({ kind: 'unavailable', generation: nextGeneration() ?? 0 })
  let transitioning = 0

  function transition(kind: 'guest' | 'unavailable' | 'member', except?: () => void, settleOrigin?: () => void) {
    const generation = nextGeneration()
    if (generation === undefined) {
      available = false
      kind = 'unavailable'
    }
    if (kind !== 'member' || !available) {
      current = undefined
    }
    pending = undefined
    const next: HubSessionSnapshot = Object.freeze(kind === 'member' && current && generation !== undefined
      ? { kind, generation, userId: current.userId }
      : { kind: kind === 'guest' && available ? 'guest' : 'unavailable', generation: generation ?? 0 })
    snapshot = next
    transitioning++
    try {
      // 先关授权，再收尾导致失效的原任务，避免它被同代广播改判成普通换号。
      try {
        settleOrigin?.()
      }
      catch {
        // 原任务的接收方抛错也不能阻断取消和通知。
      }
      for (const cancel of [...active]) {
        if (cancel !== except) {
          cancel()
        }
      }
      if (transitioning === 1) {
        for (const listener of [...listeners]) {
          try {
            listener()
          }
          catch {
            // 清理失败的订阅方不能阻断其他订阅方清除旧身份数据。
          }
        }
      }
    }
    finally {
      transitioning--
    }
    return next
  }

  function invalidateExcept(except?: () => void) {
    return transition('unavailable', except)
  }

  function run<T>(work: (scope: {
    borrow: <V>(start: () => HubTask<V>) => Promise<V>
    cancel: () => void
    isActive: () => boolean
    complete: (value: HubResult<T>) => HubResult<T>
  }) => Promise<HubResult<T>>): HubTask<HubResult<T>> {
    let stop: (() => void) | undefined
    let finish!: (result: HubResult<T>) => void
    const result = new Promise<HubResult<T>>((resolve) => {
      finish = resolve
    })
    function settle(value: HubResult<T>) {
      if (active.delete(cancel)) {
        stop = undefined
        finish(value)
      }
    }
    function cancel() {
      const abort = stop
      settle(fail('cancelled'))
      abort?.()
    }
    active.add(cancel)
    const isActive = () => active.has(cancel)
    async function borrow<V>(start: () => HubTask<V>): Promise<V> {
      if (!isActive()) {
        throw new Error('Hub operation cancelled')
      }
      const task = start()
      const abort = () => {
        try {
          task.cancel()
        }
        catch {
          available = false
          invalidateExcept()
        }
      }
      if (isActive()) {
        stop = abort
      }
      else {
        abort()
      }
      try {
        return await task.result
      }
      finally {
        stop = undefined
      }
    }
    const complete = (value: HubResult<T>) => {
      settle(value)
      return value
    }
    void work({ borrow, cancel, isActive, complete }).then(settle, () => settle(fail('transport')))
    return { result, cancel }
  }

  function request(call: SessionCall, actionKey?: string) {
    if (!available || !requestOnce || !base) {
      throw new Error('Hub host unavailable')
    }
    return requestOnce.call(host, sessionRequest(base, call, actionKey))
  }

  function accept(credential: Credential, except?: () => void): HubResult<HubUser> {
    current = credential
    previousUserId = credential.userId
    transition('member', except)
    return current === credential ? ok({ userId: credential.userId }) : fail('cancelled')
  }

  function snapshotNow(): HubSessionSnapshot {
    const observed = current ?? pending?.credential
    if (observed && !(observed.expiresAtMs > now()) && observed === (current ?? pending?.credential)) {
      invalidateExcept()
    }
    return snapshot
  }

  function activeCredential(): Credential | undefined {
    snapshotNow()
    return current
  }

  function loginFromIntent(): HubTask<HubResult<HubLoginResult>> {
    if (transitioning) {
      return delivered(fail('unavailable'))
    }
    const cleared = invalidateExcept()
    if (snapshot !== cleared || !available || !requestLoginCode || submittedCodes.size >= MAX_SUBMITTED_CODES) {
      return delivered(fail('unavailable'))
    }
    return run<HubLoginResult>(async ({ borrow, cancel, isActive, complete }) => {
      const code = await borrow(() => requestLoginCode.call(host))
      if (!isActive()) {
        return fail('cancelled')
      }
      if (!validCode(code) || submittedCodes.has(code)) {
        return fail('invalid-code')
      }
      if (submittedCodes.size >= MAX_SUBMITTED_CODES) {
        return fail('unavailable')
      }
      submittedCodes.add(code)
      // 创建会话必须是带规范 `Idempotency-Key` 的 POST；缺安全随机键时不发请求。
      const actionKey = sessionKeys ? await sessionKeys.create() : undefined
      if (!isActive()) {
        return fail('cancelled')
      }
      if (!isCanonicalIdempotencyKey(actionKey)) {
        return fail('unavailable')
      }
      const response = await borrow(() => request({ kind: 'login', code }, actionKey))
      if (!isActive()) {
        return fail('cancelled')
      }
      const body = readResponse(response, 201)
      if (!body.ok) {
        return body
      }
      const credential = readCredential(body.value, now())
      if (!credential) {
        return fail('protocol')
      }
      if (!isActive()) {
        return fail('cancelled')
      }
      if (previousUserId && previousUserId !== credential.userId) {
        const confirmation = Object.freeze({ previousUserId, nextUserId: credential.userId })
        pending = { confirmation, credential }
        return complete(ok({ kind: 'confirm-identity', confirmation }))
      }
      const adopted = accept(credential, cancel)
      return complete(adopted.ok ? ok({ kind: 'signed-in', user: adopted.value }) : adopted)
    })
  }

  function confirmIdentity(confirmation: HubIdentityConfirmation): HubResult<HubUser> {
    if (transitioning || !pending || pending.confirmation !== confirmation) {
      return fail('cancelled')
    }
    snapshotNow()
    if (!pending || pending.confirmation !== confirmation) {
      return fail('signed-out')
    }
    return accept(pending.credential)
  }

  function getMe(): HubTask<HubResult<HubUser>> {
    if (!available || transitioning) {
      return delivered(fail('unavailable'))
    }
    const credential = activeCredential()
    if (!credential) {
      return delivered(fail('signed-out'))
    }
    return run(async ({ borrow, cancel, isActive }) => {
      const response = await borrow(() => request({ kind: 'me', token: credential.token }))
      if (!isActive()) {
        return fail('cancelled')
      }
      if (!(credential.expiresAtMs > now())) {
        invalidateExcept(cancel)
        return fail('signed-out')
      }
      if (response.status === 401) {
        invalidateExcept(cancel)
      }
      const result = readResponse(response, 200)
      if (!result.ok) {
        return result
      }
      const userId = readUser(result.value)
      if (!userId) {
        return fail('protocol')
      }
      if (userId !== credential.userId) {
        invalidateExcept(cancel)
        return fail('identity-mismatch')
      }
      return ok({ userId })
    })
  }

  function revokeCurrent(): HubTask<HubResult<void>> {
    if (transitioning) {
      return delivered(fail('unavailable'))
    }
    const credential = activeCredential()
    const cleared = invalidateExcept()
    if (snapshot !== cleared || !available || !credential) {
      return delivered(fail(available ? 'signed-out' : 'unavailable'))
    }
    return run(async ({ borrow, isActive }) => {
      const response = await borrow(() => request({ kind: 'revoke', token: credential.token }))
      if (!isActive()) {
        return fail('cancelled')
      }
      const result = readResponse(response, 204)
      return result.ok ? ok(undefined) : result
    })
  }

  function matches(latest: HubSessionSnapshot, expected: HubSessionSnapshot): boolean {
    return latest.kind === expected.kind && latest.generation === expected.generation
      && (latest.kind !== 'member' || (expected.kind === 'member' && latest.userId === expected.userId))
  }

  function bindCommunity(): HubCommunityPort | undefined {
    const binding: HubCommunityBinding | undefined = base && typeof environment === 'string' && environment
      && environment.trim() === environment
      && validCommunityPrefix(pathPrefix) && typeof access === 'function'
      ? { environment, pathPrefix, access, ...(requiresAction ? { requiresAction } : {}), ...(requiresRevision ? { requiresRevision } : {}) }
      : undefined
    if (!binding || !base) {
      return
    }
    const root: string = base
    const send = requestOnce
    return Object.freeze<HubCommunityPort>({
      appBase: root,
      environment: binding.environment,
      current: snapshotNow,
      authorizationHeaders() {
        // 与 `requestOnce` 用同一份 `current`：字节上传必须和普通配图请求属于同一个会话，
        // 否则「预留成功但上传 401」这种半截状态会重演。
        return available && !transitioning && current ? { Authorization: `Bearer ${current.token}` } : undefined
      },
      onChange(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      requestOnce(expected, request, onTermination) {
        const captured = snapshotNow()
        const operation = run<HubHttpResponse>(async ({ borrow, isActive, complete }) => {
          if (!available || transitioning || !send || captured.kind === 'unavailable' || !matches(captured, expected)) {
            return fail('unavailable')
          }
          const outgoing = scopedRequest(root, binding.pathPrefix, binding, captured.kind, request)
          if (!outgoing || captured !== snapshotNow() || !isActive()) {
            return fail('unavailable')
          }
          const headers = current ? { ...outgoing.headers, Authorization: `Bearer ${current.token}` } : outgoing.headers
          const response = await borrow(() => send.call(host, { ...outgoing, headers }))
          if (captured !== snapshotNow() || !isActive()) {
            return fail('cancelled')
          }
          if (response.status === 401) {
            const reason = isUnauthorized(response) ? 'unauthorized' : 'invalid-401'
            if (captured !== snapshotNow() || !isActive()) {
              return fail('cancelled')
            }
            const result = complete(fail(reason === 'unauthorized' ? 'signed-out' : 'protocol'))
            transition('unavailable', undefined, () => onTermination?.(reason))
            return result
          }
          return response.status >= 300 && response.status < 400 ? fail('protocol') : ok(response)
        })
        return {
          result: operation.result.then((result) => {
            if (!result.ok || captured !== snapshotNow()) {
              throw new Error('Hub community request unavailable')
            }
            return result.value
          }),
          cancel: operation.cancel,
        }
      },
    })
  }

  const community = bindCommunity()

  // 本人成绩出口与社区出口共用同一会话内核和唯一 Bearer，但路径、方法、查询与头策略
  // 由 results-port 单独校验。缺部署标识、缺独立路径绑定或非成员时整体闭锁。
  function bindResults(): HubResultsPort | undefined {
    if (!base || typeof environment !== 'string' || !environment || environment.trim() !== environment
      || !validResultsPrefix(resultsPrefix) || typeof resultsAccess !== 'function') {
      return
    }
    const send = requestOnce
    const scopedBinding: HubScopedResultsBinding = { pathPrefix: resultsPrefix, access: resultsAccess }
    return Object.freeze<HubResultsPort>({
      appBase: base,
      environment,
      current: snapshotNow,
      // 凭证有效性最终由内核的 `snapshotNow` 判定；这里只交出同一个凭证对象的到期时刻，
      // 让上报授权有可信终止点，而不是在业务层另存一份有效期。
      credentialExpiresAtMs() {
        return current?.expiresAtMs
      },
      onChange(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      requestOnce(expected, request) {
        const captured = snapshotNow()
        const operation = run<HubHttpResponse>(async ({ borrow, isActive, complete }) => {
          if (!available || transitioning || !send || captured.kind !== 'member' || !matches(captured, expected)) {
            return fail('unavailable')
          }
          const outgoing = scopedResultsRequest(base, resultsPrefix, scopedBinding, captured.kind, request)
          if (!outgoing || captured !== snapshotNow() || !isActive()) {
            return fail('unavailable')
          }
          const headers = { ...outgoing.headers, Authorization: `Bearer ${current!.token}` }
          const response = await borrow(() => send.call(host, { ...outgoing, headers }))
          if (captured !== snapshotNow() || !isActive()) {
            return fail('cancelled')
          }
          if (response.status === 401) {
            const result = complete(fail(isUnauthorized(response) ? 'signed-out' : 'protocol'))
            transition('unavailable')
            return result
          }
          return response.status >= 300 && response.status < 400 ? fail('protocol') : ok(response)
        })
        return {
          result: operation.result.then((result) => {
            // 业务层已把失败映射成自己的错误码；这里只负责把内核拒绝转成任务拒绝。
            if (!result.ok) {
              throw new Error('Hub results request unavailable')
            }
            return result.value
          }),
          cancel: operation.cancel,
        }
      },
      // 游客档位不读会话凭据：当前快照必须是 guest，令牌由调用方（上报端口）持有并在最终出站绑定。
      // 401 原样交回调用方重签，不切快照也不改成员凭据——游客令牌失效不等于会话失效。
      requestAsGuest(token, request) {
        const captured = snapshotNow()
        const operation = run<HubHttpResponse>(async ({ borrow, isActive }) => {
          if (!available || transitioning || !send || captured.kind !== 'guest' || !GUEST_TOKEN.test(token)) {
            return fail('unavailable')
          }
          const outgoing = scopedResultsRequest(base, resultsPrefix, scopedBinding, 'guest', request)
          if (!outgoing || captured !== snapshotNow() || !isActive()) {
            return fail('unavailable')
          }
          const headers = { ...outgoing.headers, Authorization: `PrecisionGuest ${token}` }
          const response = await borrow(() => send.call(host, { ...outgoing, headers }))
          if (captured !== snapshotNow() || !isActive()) {
            return fail('cancelled')
          }
          return response.status >= 300 && response.status < 400 ? fail('protocol') : ok(response)
        })
        return {
          result: operation.result.then((result) => {
            if (!result.ok) {
              throw new Error('Hub guest results request unavailable')
            }
            return result.value
          }),
          cancel: operation.cancel,
        }
      },
    })
  }

  const results = bindResults()

  /**
   * 组合方给出「本轮/本页按无会话游客处理」的显式本地决定。
   *
   * 只拒绝无法实现的情况：社区出口没装配、请求出口不可用、快照已经是目标状态。
   * 时序状态（有其它请求在途、登录确认在途、状态切换中）与快照引用变化都不再拒绝：
   * `transition` 是同步的，JS 单线程下确认过程不会被别的转换插进来；拒绝只会让成绩静默只存本机。
   * 代价是这次确认会按 `transition` 的既有语义取消在途任务并清掉待确认的换号会话，
   * 用户需要重新发起登录——这是删掉时序门禁后接受的后果，不是漏判。
   */
  function confirmGuest(): GuestConfirmation {
    snapshotNow()
    if (!community) {
      return { ok: false, reason: 'no-community' }
    }
    if (!available) {
      return { ok: false, reason: 'unavailable' }
    }
    if (snapshot.kind !== 'unavailable') {
      return { ok: false, reason: 'already-set' }
    }
    transition('guest')
    return snapshotNow().kind === 'guest' ? { ok: true } : { ok: false, reason: 'unavailable' }
  }

  return { loginFromIntent, confirmIdentity, getMe, revokeCurrent, invalidate: () => invalidateExcept(), community, results, confirmGuest }
}
