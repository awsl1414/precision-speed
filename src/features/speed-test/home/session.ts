import type { createSpeedHistory } from '../../history/index.ts'
import type { SpeedTestSession, SpeedTestStartOptions, SpeedTestState } from '../index.ts'
import type { SpeedTestResultFeedback } from '../ui/result-feedback.ts'

interface SpeedTestHomeView {
  readonly state: SpeedTestState
  readonly resultFeedback?: SpeedTestResultFeedback
}

interface SpeedTestHomeSnapshot extends SpeedTestHomeView {
  readonly display?: SpeedTestHomeView
}

type History = Pick<ReturnType<typeof createSpeedHistory>, 'saveSuccessfulResult' | 'onDeleted'>

export function createSpeedTestHome(session: SpeedTestSession, history?: History) {
  const listeners = new Set<(snapshot: SpeedTestHomeSnapshot) => void>()
  let snapshot: SpeedTestHomeSnapshot = { state: { status: 'idle' } }
  let lastSuccessfulRound: string | undefined

  function publish(next: SpeedTestHomeSnapshot) {
    snapshot = next
    for (const listener of listeners) {
      listener(next)
    }
  }

  function receiveState(state: SpeedTestState) {
    if (state.status === 'running' && (state.checkingConnection || state.waitingForCandidates)) {
      publish({ state, display: snapshot.display ?? snapshot })
      return
    }
    if (state.status !== 'succeeded' || !history) {
      publish({ state })
      return
    }
    if (state.roundId === lastSuccessfulRound) {
      return
    }

    lastSuccessfulRound = state.roundId
    const saved = history.saveSuccessfulResult(state.result)
    publish(saved === 'write-failed'
      ? { state, resultFeedback: { roundId: state.roundId, history: 'failed' } }
      : { state })
  }

  session.subscribe(receiveState)
  receiveState(session.getState())
  history?.onDeleted((id) => {
    const { state: displayed } = snapshot.display ?? snapshot
    if (displayed.status === 'succeeded' && displayed.result.id === id) {
      publish(snapshot.display
        ? { state: snapshot.state, display: { state: { status: 'idle' } } }
        : { state: { status: 'idle' } })
    }
  })

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: (snapshot: SpeedTestHomeSnapshot) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: (options?: SpeedTestStartOptions) => session.start(options),
    cancel: () => session.cancel(),
    onAppHide: () => session.onAppHide(),
  }
}
