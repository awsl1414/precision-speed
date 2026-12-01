import type { createV1RoundSession, V1State } from './v1-round.ts'

interface HomeSnapshot {
  readonly state: V1State
  readonly display?: { readonly state: V1State }
}

export function createV1HomeView(session: ReturnType<typeof createV1RoundSession>) {
  const listeners = new Set<(current: HomeSnapshot) => void>()
  let snapshot: HomeSnapshot = { state: session.getState() }
  session.subscribe((state) => {
    const next = state.status === 'running' && (state.checkingConnection || state.waitingForCandidates)
      ? { state, display: snapshot.display ?? { state: snapshot.state } }
      : { state }
    snapshot = next
    for (const listener of listeners) {
      if (snapshot !== next) {
        break
      }
      listener(next)
    }
  })
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: (current: HomeSnapshot) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start: () => session.startRound()?.result ?? Promise.resolve(undefined),
    cancel: session.cancel,
    onPageShow: session.onPageShow,
    onPageUnload: session.onPageUnload,
    onAppHide: session.onAppHide,
  }
}
