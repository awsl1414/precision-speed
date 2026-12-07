import type { V1State } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createV1HomeView } from '../../src/features/speed-test/home/v1-view.ts'

type Listener = (state: V1State) => void

function session(initial: V1State) {
  const listeners = new Set<Listener>()
  let current = initial
  return {
    getState: () => current,
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    startRound: () => undefined,
    cancel: () => {},
    onPageShow: () => {},
    onPageUnload: () => {},
    onAppHide: () => {},
    emit(next: V1State) {
      current = next
      for (const listener of [...listeners]) {
        listener(next)
      }
    },
  }
}

function succeeded(overrides: Partial<Extract<V1State, { status: 'succeeded' }>> = {}): V1State {
  return {
    status: 'succeeded',
    roundId: 'round-1',
    probeMs: 12,
    controlKind: 'socket',
    budgetLimited: {},
    result: { latencyMs: 23, downloadMbps: 433.93, uploadMbps: 42.05, completedAt: 1796083199000, networkType: 'wifi', nodeLabel: '上海测速节点' },
    ...overrides,
  }
}

test('本机留存成功时下发「已保存」反馈与常驻公开入口，并绑定本轮轮次', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'saved', canOpenPublicPreview: true })
})

test('本机留存失败时下发 failed，卡片据此显示未存入提示，入口仍然在', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'not-retained' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'failed', canOpenPublicPreview: true })
})

test('没有留存配置时不下发历史字段，但仍给出常驻的公开入口', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded())
  // `history` 仍然只在真的有留存结论时出现：未知不算失败。
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', canOpenPublicPreview: true })
})

test('没有保存回执时反馈给出可点的入口但不给 resultId', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  const feedback = home.getSnapshot().resultFeedback
  assert.ok(feedback)
  assert.deepEqual(Object.keys(feedback).sort(), ['canOpenPublicPreview', 'history', 'roundId'])
  assert.equal(feedback.comparison, undefined)
  assert.equal(feedback.canOpenPublicPreview, true)
  assert.equal(feedback.resultId, undefined)
  assert.equal(feedback.publicationAction, undefined)
})

test('起测新一轮时，反馈仍描述正在显示的那一轮，不把旧提示带成新一轮结果', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'not-retained' } }))
  s.emit({
    status: 'running',
    roundId: 'round-2',
    phase: 'connecting',
    waitingForCandidates: true,
    reading: null,
    completed: {},
    controlKind: 'socket',
  })
  const snapshot = home.getSnapshot()
  assert.equal(snapshot.state.status, 'running')
  assert.equal(snapshot.display?.state.status, 'succeeded')
  assert.deepEqual(snapshot.resultFeedback, { roundId: 'round-1', history: 'failed', canOpenPublicPreview: true })
})

test('测速中断没有成功结果时不下发任何结果反馈', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit({ status: 'stopped', roundId: 'round-3', reason: 'timeout', probeMs: 0, controlKind: 'socket', completed: {} })
  assert.equal(home.getSnapshot().resultFeedback, undefined)
})

test('本机记录带上保存回执时，结果反馈给出公开入口与私存 resultId', () => {
  const s = session({ status: 'idle' })
  const resultId = '11111111-1111-4111-8111-111111111111'
  const home = createV1HomeView(s, { readProvenance: id => id === 'local-v1-1' ? { resultId } : undefined })
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, {
    roundId: 'round-1',
    history: 'saved',
    canOpenPublicPreview: true,
    resultId,
  })
})

test('回执已过保留期或本轮未留存时，仍给入口但不给 resultId（未保存）', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s, { readProvenance: () => undefined })
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'saved', canOpenPublicPreview: true })

  s.emit(succeeded({ localHistory: { kind: 'not-retained' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'failed', canOpenPublicPreview: true })
})

test('回执晚于结果发布到达时，重算反馈后才补上 resultId', () => {
  const s = session({ status: 'idle' })
  let bound: { readonly resultId: string } | undefined
  const home = createV1HomeView(s, { readProvenance: () => bound })
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  // 入口从成功那一刻就在，回执只决定能不能直接进公开预览。
  assert.equal(home.getSnapshot().resultFeedback?.canOpenPublicPreview, true)
  assert.equal(home.getSnapshot().resultFeedback?.resultId, undefined)

  bound = { resultId: '11111111-1111-4111-8111-111111111111' }
  home.refreshResultFeedback()
  assert.equal(home.getSnapshot().resultFeedback?.canOpenPublicPreview, true)
  assert.equal(home.getSnapshot().resultFeedback?.resultId, bound.resultId)
})

test('没有保存回执时把上报失败原因一起下发，有回执或未接入上报时不下发', () => {
  const s = session({ status: 'idle' })
  let failure: 'signed-out' | 'network' | undefined = 'signed-out'
  const home = createV1HomeView(s, {
    readProvenance: () => undefined,
    readReportingFailure: () => failure,
  })

  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.equal(home.getSnapshot().resultFeedback?.reportingFailure, 'signed-out', '没有回执时说明原因')

  failure = 'network'
  home.refreshResultFeedback()
  assert.equal(home.getSnapshot().resultFeedback?.reportingFailure, 'network')

  // 有回执时不带原因：这一轮确实保存成功了。
  failure = undefined
  const source = session({ status: 'idle' })
  const withReceipt = createV1HomeView(source, {
    readProvenance: () => ({ resultId: '11111111-1111-4111-8111-111111111111' }),
    readReportingFailure: () => 'network',
  })
  source.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.equal(withReceipt.getSnapshot().resultFeedback?.reportingFailure, undefined, '有回执时不得下发失败原因')
})

test('未接入上报（没有读取器）时不下发 reportingFailure', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.equal(home.getSnapshot().resultFeedback?.reportingFailure, undefined)
})
