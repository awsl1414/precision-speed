import type { createSpeedHistory } from '../../history/index.ts'
import type { SpeedTestSession, SpeedTestState } from '../index.ts'
import type { SpeedTestResultFeedback } from '../ui/result-feedback.ts'

interface SpeedTestHomeSnapshot {
  readonly state: SpeedTestState
  readonly resultFeedback?: SpeedTestResultFeedback
}

type History = Pick<ReturnType<typeof createSpeedHistory>, 'saveSuccessfulResult' | 'onDeleted'>

export function createSpeedTestHome(session: SpeedTestSession, history: History) {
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
    if (state.status !== 'succeeded') {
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
  history.onDeleted((id) => {
    if (snapshot.state.status === 'succeeded' && snapshot.state.result.id === id) {
      publish({ state: { status: 'idle' } })
    }
  })

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: (snapshot: SpeedTestHomeSnapshot) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: () => session.start(),
    cancel: () => session.cancel(),
    onAppHide: () => session.onAppHide(),
  }
}
