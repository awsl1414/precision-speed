import type { createV1RoundSession, V1State } from './v1-round.ts'

interface HomeSnapshot {
  readonly state: V1State
  readonly display?: { readonly state: V1State }
  // 远端未开启成绩保存时 Hub 不保存本轮；首页据此显示明确状态，不把本机成功当成远端已保存。
  readonly reporting?: 'disabled'
}

type Session = ReturnType<typeof createV1RoundSession>

export function createV1HomeView(session: Pick<Session, 'getState' | 'subscribe' | 'startRound' | 'cancel' | 'onPageShow' | 'onPageUnload' | 'onAppHide'>) {
  const listeners = new Set<(current: HomeSnapshot) => void>()
  let snapshot: HomeSnapshot = { state: session.getState() }
  // 只对返回 disabled 的那一轮标状态；新一轮起测后自然失效，不把旧轮提示带过去。
  let disabledRound: string | undefined
  function report(state: V1State): { reporting?: 'disabled' } {
    return state.status === 'succeeded' && state.roundId === disabledRound ? { reporting: 'disabled' } : {}
  }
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
      ? { state, display: snapshot.display ?? { state: snapshot.state }, ...report(state) }
      : { state, ...report(state) }
    publish(next)
  })
  return {
    forgetLocalResult(id: string) {
      const state = snapshot.display?.state
      if (state?.status === 'succeeded' && state.localHistory?.kind === 'retained' && state.localHistory.id === id) {
        publish({ state: snapshot.state, display: { state: { status: 'idle' } } })
      }
    },
    // 只标记当前这轮成功结果；起测新一轮或离页后不再沿用旧提示。
    markReportingDisabled() {
      const state = snapshot.state
      if (state.status === 'succeeded') {
        disabledRound = state.roundId
        publish({ ...snapshot, reporting: 'disabled' })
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
