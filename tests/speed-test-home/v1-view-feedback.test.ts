/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器。 */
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

test('本机留存成功时只下发「已保存」反馈，并绑定本轮轮次', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'saved' })
})

test('本机留存失败时下发 failed，卡片据此显示未存入提示', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'not-retained' } }))
  assert.deepEqual(home.getSnapshot().resultFeedback, { roundId: 'round-1', history: 'failed' })
})

test('没有留存配置时不下发历史字段：不把未知当失败', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded())
  assert.equal(home.getSnapshot().resultFeedback, undefined)
})

test('当前构建没有排行对比与公开结果：反馈里不出现 comparison 或公开字段', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit(succeeded({ localHistory: { kind: 'retained', id: 'local-v1-1' } }))
  const feedback = home.getSnapshot().resultFeedback
  assert.ok(feedback)
  assert.deepEqual(Object.keys(feedback).sort(), ['history', 'roundId'])
  assert.equal(feedback.comparison, undefined)
  assert.equal(feedback.canOpenPublicPreview, undefined)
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
  assert.deepEqual(snapshot.resultFeedback, { roundId: 'round-1', history: 'failed' })
})

test('测速中断没有成功结果时不下发任何结果反馈', () => {
  const s = session({ status: 'idle' })
  const home = createV1HomeView(s)
  s.emit({ status: 'stopped', roundId: 'round-3', reason: 'timeout', probeMs: 0, controlKind: 'socket', completed: {} })
  assert.equal(home.getSnapshot().resultFeedback, undefined)
})
