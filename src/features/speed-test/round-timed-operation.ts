import type { RoundClock, RoundOperation } from './candidate-round-contract.ts'

export type TimedOutcome<T>
  = | { readonly kind: 'received', readonly value: T }
    | { readonly kind: 'timeout' | 'cancelled' | 'failed' }

export function runTimedOperation<T>(
  clock: RoundClock,
  deadlineMs: number,
  start: () => RoundOperation<T>,
): RoundOperation<TimedOutcome<T>> {
  let settled = false
  let operation: RoundOperation<T> | undefined
  let stopTimer: (() => void) | undefined
  let finish: (outcome: TimedOutcome<T>, stop?: boolean) => void = () => {}
  const stopOperation = () => {
    try {
      operation?.cancel()
    }
    catch {
      // 结果已封存，宿主释放失败不能恢复轮次。
    }
  }

  const result = new Promise<TimedOutcome<T>>((resolve) => {
    finish = (outcome, stop = true) => {
      if (settled) {
        return
      }
      settled = true
      stopTimer?.()
      resolve(outcome)
      if (stop) {
        stopOperation()
      }
    }

    const arm = () => {
      const remaining = deadlineMs - clock.now()
      if (remaining <= 0) {
        finish({ kind: 'timeout' })
      }
      else if (!settled) {
        stopTimer = clock.schedule(remaining, arm)
      }
    }

    arm()
    if (settled) {
      return
    }
    try {
      operation = start()
      if (settled) {
        stopOperation()
      }
      else if (clock.now() >= deadlineMs) {
        finish({ kind: 'timeout' })
      }
      void operation.result.then(
        (value) => {
          if (clock.now() >= deadlineMs) {
            finish({ kind: 'timeout' })
          }
          else {
            finish({ kind: 'received', value }, false)
          }
        },
        () => finish({ kind: clock.now() >= deadlineMs ? 'timeout' : 'failed' }),
      )
    }
    catch {
      finish({ kind: clock.now() >= deadlineMs ? 'timeout' : 'failed' })
    }
  })

  return { result, cancel: () => finish({ kind: 'cancelled' }) }
}
