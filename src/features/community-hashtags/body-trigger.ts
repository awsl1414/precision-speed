import { isUnicodeWhitespace } from '../../../shared/community/topic-name.ts'

export type BodyInputPhase = 'committed' | 'composing' | 'unknown'

// 调用方先把宿主光标和选区换算成 UTF-16 偏移，裁剪和回填才能共享同一坐标。
export interface BodySnapshot {
  readonly body: string
  readonly cursor?: number
}

export interface BodyInput extends BodySnapshot {
  readonly phase: BodyInputPhase
}

export interface BodyEdit extends BodyInput {
  // 合成中保留上一份已提交正文，提交时才能区分新输入和已出现的井号。
  readonly previousBody: string
  readonly previousSelection?: { readonly start: number, readonly end: number }
}

export interface BodyTopicTrigger {
  readonly prefix: string
  readonly suffix: string
  readonly query: string
}

function isBodyOffset(body: string, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > body.length) {
    return false
  }
  const before = body.charCodeAt(offset - 1)
  const after = body.charCodeAt(offset)
  return !(before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF)
}

export function detectBodyTopicTrigger(edit: BodyEdit): BodyTopicTrigger | undefined {
  const { body, cursor, phase, previousBody, previousSelection } = edit
  if (phase !== 'committed' || cursor === undefined || body === previousBody || !isBodyOffset(body, cursor)) {
    return
  }
  const start = cursor - 1
  if (body.charAt(start) !== '#' || (start !== 0 && !isUnicodeWhitespace(body.charAt(start - 1)))) {
    return
  }
  const end = previousSelection?.end ?? start
  if ((previousSelection && previousSelection.start !== start) || end < start
    || !isBodyOffset(previousBody, start) || !isBodyOffset(previousBody, end)) {
    return
  }
  const prefix = previousBody.slice(0, start)
  const suffix = previousBody.slice(end)
  if (body === `${prefix}#${suffix}`) {
    return { prefix, suffix, query: '' }
  }
}

// 只传入同一选择器的正文内搜索编辑。独立搜索框的值不属于正文区间。
export function trackBodyTopicQuery(trigger: BodyTopicTrigger, input: BodyInput): BodyTopicTrigger {
  const { prefix, suffix } = trigger
  const queryStart = prefix.length + 1
  const { body, cursor, phase } = input
  if (phase === 'committed' && cursor === body.length - suffix.length && cursor >= queryStart
    && isBodyOffset(body, cursor) && body.startsWith(`${prefix}#`) && body.endsWith(suffix)) {
    return { prefix, suffix, query: body.slice(queryStart, cursor) }
  }
  return trigger
}

// 选择器确认可以晚于正文输入事件。只有记录过的原文仍完整匹配时才消费触发区间。
export function finishBodyTopicTrigger(
  trigger: BodyTopicTrigger,
  current: BodyInput,
  decision: 'select' | 'cancel',
): BodySnapshot {
  const { prefix, suffix, query } = trigger
  if (decision === 'select' && current.phase === 'committed' && current.body === `${prefix}#${query}${suffix}`) {
    return { body: prefix + suffix, cursor: prefix.length }
  }
  return current
}
