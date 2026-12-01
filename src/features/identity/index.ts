import type { IdentityResponseV1, IdentitySessionData } from '../../../shared/cloud/index.ts'
import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPort, IdentityPrompt, IdentitySnapshot, IdentityState } from './contracts.ts'

export type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPort, IdentityPrompt, IdentitySnapshot, IdentityState } from './contracts.ts'

export const identityDescriptions: Record<IdentityAction, string> = {
  'publish-score': '登录后可以公开这条成绩，并管理自己发布的记录。',
  'withdraw-score': '请重新登录以确认这条成绩属于你。操作页面会保留。',
  'withdraw-ranking-score': '请重新登录后撤回自己的公开成绩。',
  'delete-published-history': '这条历史记录已公开。请重新登录以确认归属，再删除并撤回。',
  'publish-post': '登录后可以发布这篇帖子，并管理自己的社区内容。你填写的草稿会保留。',
  'reply': '登录后即可继续发送回复，已填写的内容会保留。',
  'delete-community-content': '请重新登录后继续管理自己的社区内容。',
  'report': '登录后可继续提交已选原因。你会回到刚才的举报页面。',
  'moderate': '登录后将核对维护权限，并进入举报处理。',
}

const guest = { status: 'guest' } as const
const expired = { status: 'expired' } as const
const unavailable = { code: 'UNAVAILABLE', retryable: true } as const
const forbidden = { status: 'failed', error: { code: 'FORBIDDEN', retryable: false } } as const

interface Confirmation {
  action: IdentityAction
  description: string
  resolve: (result: EnsureSessionResult) => void
  beforeLogin?: IdentityState
}

export function createIdentityClient(port: IdentityPort, now: () => number = Date.now) {
  let credential: IdentityCredential | null | undefined
  let session: IdentityState = guest
  let prompt: IdentityPrompt | null = null
  let pending: Confirmation | undefined
  let refresh: { credential: IdentityCredential, result: Promise<IdentityState> } | undefined
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()

  function publish(): void {
    const snapshot = { session, prompt }
    for (const listener of listeners) {
      listener(snapshot)
    }
  }

  function storedCredential(): IdentityCredential | null {
    // 发行产物的共享块也会被匿名页面加载，只有会话操作才读取本机凭据。
    if (credential === undefined) {
      credential = port.readCredential()
    }
    return credential
  }

  function invalidateSession(sessionToken: string): void {
    if (storedCredential()?.sessionToken === sessionToken) {
      credential = null
      session = expired
      port.writeCredential(null)
      publish()
    }
  }

  function currentSession(): IdentityState {
    const stored = storedCredential()
    if (stored && stored.expiresAtMs <= now()) {
      invalidateSession(stored.sessionToken)
    }
    return session
  }

  function currentCredential(): IdentityCredential | null {
    return currentSession().status === 'valid' ? storedCredential() : null
  }

  function getSnapshot(): IdentitySnapshot {
    return { session: currentSession(), prompt }
  }

  function subscribe(listener: (snapshot: IdentitySnapshot) => void): () => void {
    const snapshot = getSnapshot()
    listeners.add(listener)
    listener(snapshot)
    return () => {
      listeners.delete(listener)
    }
  }

  function saveSession(sessionToken: string, data: IdentitySessionData): void {
    const { expiresAtMs, nickname, canModerate } = data
    session = { status: 'valid', identity: { expiresAtMs, nickname, canModerate } }
    if (credential?.sessionToken !== sessionToken || credential.expiresAtMs !== expiresAtMs) {
      credential = { sessionToken, expiresAtMs }
      port.writeCredential(credential)
    }
  }

  function refreshFailure(error: IdentityFailure): IdentityState {
    const failed = { status: 'failed', error } as const
    if (session.status !== 'valid') {
      session = failed
      publish()
    }
    return failed
  }

  async function checkCredential(candidate: IdentityCredential): Promise<IdentityState> {
    const { sessionToken } = candidate
    try {
      const result = await port.request<'identity.session'>({ v: 1, op: 'identity.session', input: {}, sessionToken })
      if (credential !== candidate || currentSession().status === 'expired') {
        return session
      }
      if (result.ok) {
        if (result.data.expiresAtMs <= now()) {
          invalidateSession(sessionToken)
          return session
        }
        saveSession(sessionToken, result.data)
        publish()
        return session
      }
      if (result.error.code === 'AUTH_REQUIRED') {
        invalidateSession(sessionToken)
        return session
      }
      return refreshFailure(result.error)
    }
    catch {
      currentSession()
      return credential === candidate ? refreshFailure(unavailable) : session
    }
  }

  function refreshSession(): Promise<IdentityState> {
    currentSession()
    if (!credential) {
      return Promise.resolve(session)
    }
    if (refresh?.credential === credential) {
      return refresh.result
    }

    const candidate = credential
    const result = checkCredential(candidate).finally(() => {
      if (refresh?.credential === candidate) {
        refresh = undefined
      }
    })
    refresh = { credential: candidate, result }
    return result
  }

  function finish(confirmation: Confirmation, result: EnsureSessionResult): void {
    pending = undefined
    prompt = null
    publish()
    confirmation.resolve(result)
  }

  async function checkConfirmation(confirmation: Confirmation): Promise<void> {
    const current = currentSession()
    const checked = await (credential && (current.status !== 'valid' || confirmation.action === 'moderate' || refresh)
      ? refreshSession()
      : current)
    if (pending !== confirmation) {
      return
    }
    if (checked.status === 'failed') {
      finish(confirmation, { status: 'failed', error: checked.error })
      return
    }

    const currentToken = currentCredential()
    if (currentToken && session.status === 'valid') {
      finish(confirmation, confirmation.action === 'moderate' && !session.identity.canModerate
        ? forbidden
        : { status: 'ready', credential: currentToken })
      return
    }

    confirmation.beforeLogin = session
    prompt = { status: 'prompt', action: confirmation.action, description: confirmation.description }
    publish()
  }

  function ensureSession(action: IdentityAction, options: { resultSaved?: boolean } = {}): Promise<EnsureSessionResult> {
    if (pending) {
      return Promise.resolve({ status: 'busy' })
    }
    const description = identityDescriptions[action] + (action === 'publish-score' && options.resultSaved ? '本次结果已保存。' : '')
    return new Promise((resolve) => {
      const confirmation = { action, description, resolve }
      pending = confirmation
      void checkConfirmation(confirmation)
    })
  }

  function failLogin(confirmation: Confirmation, error: IdentityFailure): void {
    session = { status: 'failed', error }
    prompt = { status: 'failed', action: confirmation.action, description: confirmation.description, error }
    publish()
  }

  async function login(): Promise<void> {
    const confirmation = pending
    if (!confirmation || !prompt || prompt.status === 'logging-in' || prompt.error?.retryable === false) {
      return
    }

    session = { status: 'logging-in' }
    prompt = { status: 'logging-in', action: confirmation.action, description: confirmation.description }
    publish()
    if (pending !== confirmation) {
      return
    }

    let result: IdentityResponseV1<'identity.open'>
    try {
      result = await port.request({ v: 1, op: 'identity.open', input: {} })
    }
    catch {
      if (pending === confirmation) {
        failLogin(confirmation, unavailable)
      }
      return
    }
    if (pending !== confirmation) {
      return
    }
    if (!result.ok) {
      failLogin(confirmation, result.error)
      return
    }
    if (result.data.expiresAtMs <= now()) {
      failLogin(confirmation, { code: 'AUTH_REQUIRED', retryable: true })
      return
    }

    saveSession(result.data.sessionToken, result.data)
    // 登录仅恢复确认界面。业务请求在下一次原操作确认取得凭据后才可发出。
    finish(confirmation, confirmation.action === 'moderate' && !result.data.canModerate
      ? forbidden
      : { status: 'confirm-again' })
  }

  function cancelLogin(): void {
    if (pending) {
      session = pending.beforeLogin ?? session
      finish(pending, { status: 'cancelled' })
    }
  }

  return { ensureSession, currentSession, currentCredential, refreshSession, invalidateSession, getSnapshot, subscribe, login, cancelLogin }
}
