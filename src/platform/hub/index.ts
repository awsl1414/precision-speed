import type { Credential, HubResult } from './protocol.ts'
import type { HubSessionHost, HubTask, SessionCall } from './transport.ts'
import { fail, ok, readCredential, readResponse, readUser, validCode } from './protocol.ts'
import { appBase, sessionRequest } from './transport.ts'

export type { HubFailure, HubResult } from './protocol.ts'
export type { HubHttpRequest, HubHttpResponse, HubSessionHost, HubTask } from './transport.ts'

export interface HubUser {
  readonly userId: string
}

export interface HubIdentityConfirmation {
  readonly previousUserId: string
  readonly nextUserId: string
}

export type HubLoginResult =
  | { readonly kind: 'signed-in', readonly user: HubUser }
  | { readonly kind: 'confirm-identity', readonly confirmation: HubIdentityConfirmation }

export interface HubSessionClient {
  readonly loginFromIntent: () => HubTask<HubResult<HubLoginResult>>
  readonly confirmIdentity: (confirmation: HubIdentityConfirmation) => HubResult<HubUser>
  readonly getMe: () => HubTask<HubResult<HubUser>>
  readonly revokeCurrent: () => HubTask<HubResult<void>>
  readonly invalidate: () => void
}

const submittedCodes = new Set<string>()
const MAX_SUBMITTED_CODES = 4096

function delivered<T>(result: HubResult<T>): HubTask<HubResult<T>> {
  return { result: Promise.resolve(result), cancel: () => {} }
}

export function createHubSessionClient(
  target: { readonly origin: unknown, readonly app: unknown },
  host?: HubSessionHost,
  now: () => number = Date.now,
): HubSessionClient {
  const base = appBase(target.origin, target.app)
  const requestOnce = host?.requestOnce
  const requestLoginCode = host?.requestLoginCode
  let available = Boolean(base) && typeof requestOnce === 'function' && typeof requestLoginCode === 'function'
  let current: Credential | undefined
  let previousUserId: string | undefined
  let pending: { readonly confirmation: HubIdentityConfirmation, readonly credential: Credential } | undefined
  const active = new Set<() => void>()

  function invalidateExcept(except?: () => void) {
    current = undefined
    pending = undefined
    for (const cancel of [...active]) {
      if (cancel !== except) {
        cancel()
      }
    }
  }

  function run<T>(work: (scope: {
    borrow: <V>(start: () => HubTask<V>) => Promise<V>
    cancel: () => void
    isActive: () => boolean
    complete: (value: HubResult<T>) => HubResult<T>
  }) => Promise<HubResult<T>>): HubTask<HubResult<T>> {
    let stop: (() => void) | undefined
    let finish!: (result: HubResult<T>) => void
    const result = new Promise<HubResult<T>>((resolve) => { finish = resolve })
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

  function request(call: SessionCall) {
    if (!available || !requestOnce || !base) {
      throw new Error('Hub host unavailable')
    }
    return requestOnce.call(host, sessionRequest(base, call))
  }

  function accept(credential: Credential): HubUser {
    current = credential
    previousUserId = credential.userId
    return { userId: credential.userId }
  }

  function activeCredential(): Credential | undefined {
    if (current && !(current.expiresAtMs > now())) {
      invalidateExcept()
    }
    return current
  }

  function loginFromIntent(): HubTask<HubResult<HubLoginResult>> {
    invalidateExcept()
    if (!available || !requestLoginCode || submittedCodes.size >= MAX_SUBMITTED_CODES) {
      return delivered(fail('unavailable'))
    }
    return run<HubLoginResult>(async ({ borrow, isActive, complete }) => {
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
      const response = await borrow(() => request({ kind: 'login', code }))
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
      if (previousUserId && previousUserId !== credential.userId) {
        const confirmation = Object.freeze({ previousUserId, nextUserId: credential.userId })
        pending = { confirmation, credential }
        return complete(ok({ kind: 'confirm-identity', confirmation }))
      }
      return complete(ok({ kind: 'signed-in', user: accept(credential) }))
    })
  }

  function confirmIdentity(confirmation: HubIdentityConfirmation): HubResult<HubUser> {
    if (!pending || pending.confirmation !== confirmation) {
      return fail('cancelled')
    }
    const { credential } = pending
    pending = undefined
    return credential.expiresAtMs > now() ? ok(accept(credential)) : fail('signed-out')
  }

  function getMe(): HubTask<HubResult<HubUser>> {
    if (!available) {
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
    const credential = activeCredential()
    invalidateExcept()
    if (!available || !credential) {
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

  return { loginFromIntent, confirmIdentity, getMe, revokeCurrent, invalidate: () => invalidateExcept() }
}
