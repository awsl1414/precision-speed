import type { EnsureSessionResult, IdentitySnapshot, IdentitySurface } from './contracts.ts'

/**
 * 未装配 Hub 时的闭锁身份：不发请求、不登录、不读本机凭据。
 *
 * 只有构建没带 `VITE_PRECISION_SPEED_HUB_TRUSTED=1` 且配置齐全时才会走到这里。
 * 与各端口的「无会话」闭锁同一形状：会话操作一律返回可重试的 `UNAVAILABLE`，
 * 页面按既有失败文案呈现，而不是另造一套「未配置」错误类型。
 */
export function createClosedIdentity(): IdentitySurface {
  const snapshot: IdentitySnapshot = { session: { status: 'guest' }, prompt: null }
  const closed = (): EnsureSessionResult => ({ status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } })

  return {
    ensureSession: () => Promise.resolve(closed()),
    currentSession: () => snapshot.session,
    currentCredential: () => null,
    refreshSession: () => Promise.resolve(snapshot.session),
    invalidateSession: () => {},
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listener(snapshot)
      return () => {}
    },
    login: () => Promise.resolve(),
    cancelLogin: () => {},
  }
}

/**
 * 闭锁身份的共享实例。社区页与举报页必须看到同一份会话提示，
 * 因此和 Hub 身份一样只建一个，而不是每个来源各建一个。
 */
export const closedIdentity = createClosedIdentity()
