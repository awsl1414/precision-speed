import type { createIdentityClient } from '../identity/index.ts'
import { ModerationError } from './client.ts'
import { describeModerationError } from './presentation.ts'

export type ModerationAccessState
  = | { phase: 'checking' | 'login' | 'ready' | 'forbidden' }
    | { phase: 'error', message: string }

type Identity = Pick<ReturnType<typeof createIdentityClient>, 'ensureSession' | 'invalidateSession' | 'getSnapshot' | 'cancelLogin'>

export function createModerationAccess(identity: Identity, publish: (state: ModerationAccessState) => void) {
  let disposed = false
  let checking = false

  function deny(error: unknown) {
    publish(error instanceof ModerationError && error.code === 'FORBIDDEN'
      ? { phase: 'forbidden' }
      : { phase: 'error', message: describeModerationError(error, '暂时无法核验维护权限，请稍后重试。') })
  }

  async function authorize(write: boolean): Promise<string | undefined> {
    checking = true
    try {
      let result = await identity.ensureSession('moderate')
      if (!disposed && !write && result.status === 'confirm-again') {
        result = await identity.ensureSession('moderate')
      }
      if (disposed) {
        return
      }
      switch (result.status) {
        case 'ready':
          publish({ phase: 'ready' })
          return result.credential.sessionToken
        case 'confirm-again':
          publish({ phase: 'ready' })
          break
        case 'failed':
          deny(new ModerationError(result.error))
          break
        default:
          publish({ phase: 'login' })
      }
    }
    finally {
      checking = false
    }
  }

  async function run<Data>(operation: (token: string) => Promise<Data>, mode: 'read' | 'write' = 'read'): Promise<Data | undefined> {
    if (disposed || checking) {
      return
    }
    let token = await authorize(mode === 'write')
    if (!token || disposed) {
      return
    }
    try {
      try {
        return await operation(token)
      }
      catch (error) {
        if (!(error instanceof ModerationError) || error.code !== 'AUTH_REQUIRED') {
          throw error
        }
        identity.invalidateSession(token)
        if (disposed) {
          return
        }
        publish({ phase: 'checking' })
        const renewed = await authorize(mode === 'write')
        if (mode === 'read' && renewed && !disposed) {
          token = renewed
          return await operation(token)
        }
      }
    }
    catch (error) {
      if (error instanceof ModerationError && error.code === 'AUTH_REQUIRED') {
        identity.invalidateSession(token)
        if (!disposed) {
          publish({ phase: 'login' })
        }
        return
      }
      if (error instanceof ModerationError && error.code === 'FORBIDDEN') {
        if (!disposed) {
          deny(error)
        }
        return
      }
      throw error
    }
  }

  function dispose() {
    disposed = true
    if (checking) {
      const { prompt } = identity.getSnapshot()
      if (!prompt || prompt.action === 'moderate') {
        identity.cancelLogin()
      }
    }
  }

  return { run, dispose, isChecking: () => checking }
}
