import type { createIdentityClient } from '../identity/index.ts'

export function bindCommunityOwnership(
  identity: ReturnType<typeof createIdentityClient>,
  viewerChanged: (sessionToken: string | undefined) => void,
) {
  let sessionToken: string | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined

  function syncViewer() {
    const credential = identity.currentCredential()
    clearTimeout(expiryTimer)
    if (credential) {
      expiryTimer = setTimeout(syncViewer, Math.max(1, Math.min(2_147_483_647, credential.expiresAtMs - Date.now())))
    }
    if (sessionToken !== credential?.sessionToken) {
      sessionToken = credential?.sessionToken
      viewerChanged(sessionToken)
    }
  }

  const unsubscribe = identity.subscribe(syncViewer)

  return {
    token: () => sessionToken,
    matches: (token: string | undefined) =>
      token !== undefined && sessionToken === token && identity.currentCredential()?.sessionToken === token,
    refresh() {
      syncViewer()
      void identity.refreshSession()
    },
    dispose() {
      unsubscribe()
      clearTimeout(expiryTimer)
    },
  }
}
