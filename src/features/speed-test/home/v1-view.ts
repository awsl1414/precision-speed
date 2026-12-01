import type { createV1RoundSession, V1State } from './v1-round.ts'

interface HomeSnapshot {
  readonly state: V1State
  readonly display?: { readonly state: V1State }
}

type Session = ReturnType<typeof createV1RoundSession>

export function createV1HomeView(session: Pick<Session, 'getState' | 'subscribe' | 'startRound' | 'cancel' | 'onPageShow' | 'onPageUnload' | 'onAppHide'>) {
  const listeners = new Set<(current: HomeSnapshot) => void>()
  let snapshot: HomeSnapshot = { state: session.getState() }
  function publish(next: HomeSnapshot) {
    snapshot = next
    for (const listener of listeners) {
      if (snapshot !== next) {
        break
      }
      listener(next)
    }
  }
  session.subscribe((state) => {
    const next = state.status === 'running' && (state.checkingConnection || state.waitingForCandidates)
      ? { state, display: snapshot.display ?? { state: snapshot.state } }
      : { state }
    publish(next)
  })
  return {
    forgetLocalResult(id: string) {
      const state = snapshot.display?.state
      if (state?.status === 'succeeded' && state.localHistory?.kind === 'retained' && state.localHistory.id === id) {
        publish({ state: snapshot.state, display: { state: { status: 'idle' } } })
      }
    },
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
