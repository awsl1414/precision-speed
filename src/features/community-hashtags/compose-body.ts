import type { BodyInput, BodyTopicTrigger } from './body-trigger.ts'
import { detectBodyTopicTrigger, finishBodyTopicTrigger, trackBodyTopicQuery } from './body-trigger.ts'

interface TextareaDetail {
  value?: string
  cursor?: number
  isComposing?: boolean
}

export interface TextareaEvent {
  detail?: TextareaDetail
}

export function createComposeBodyInput() {
  let current: BodyInput = { body: '', phase: 'committed' }
  let trigger: BodyTopicTrigger | undefined
  let composing = false
  let awaitingCommittedInput = false
  let beforeCursor: { body: string, previousBody: string } | undefined

  function commit(detail?: TextareaDetail, detect = true, mayReceiveCursor = false) {
    if (typeof detail?.value !== 'string') {
      return
    }
    const { value: body, cursor } = detail
    const hasCursor = cursor !== undefined && Number.isInteger(cursor) && cursor >= 0 && cursor <= body.length
    const previousBody = beforeCursor?.body === body ? beforeCursor.previousBody : current.body
    // 合成结束可能先给出正文，后续 input 才带光标。仅为同一正文保留原比较基准。
    beforeCursor = detect && mayReceiveCursor && !hasCursor ? { body, previousBody } : undefined
    awaitingCommittedInput = false
    current = { body, cursor: hasCursor ? cursor : undefined, phase: 'committed' }
    trigger = trigger
      ? trackBodyTopicQuery(trigger, current)
      : detect ? detectBodyTopicTrigger({ ...current, previousBody }) : undefined
    return { body, trigger }
  }

  return {
    reset(body: string) {
      current = { body, phase: 'committed' }
      trigger = undefined
      composing = false
      awaitingCommittedInput = false
      beforeCursor = undefined
    },
    compositionStart() {
      composing = true
      awaitingCommittedInput = false
      beforeCursor = undefined
    },
    input(detail?: TextareaDetail) {
      composing = detail?.isComposing ?? composing
      if (!composing) {
        return commit(detail)
      }
    },
    compositionEnd(detail?: TextareaDetail, detect = true) {
      composing = false
      awaitingCommittedInput = true
      return commit(detail, detect, true)
    },
    blur(detail?: TextareaDetail) {
      if (composing || awaitingCommittedInput) {
        composing = false
        awaitingCommittedInput = false
        return commit(detail, false)
      }
      beforeCursor = undefined
    },
    finish(decision: 'select' | 'cancel') {
      if (!trigger) {
        return
      }
      const result = finishBodyTopicTrigger(trigger, { ...current, phase: composing ? 'composing' : 'committed' }, decision)
      current = { ...result, phase: 'committed' }
      trigger = undefined
      composing = false
      awaitingCommittedInput = false
      beforeCursor = undefined
      return result
    },
  }
}
