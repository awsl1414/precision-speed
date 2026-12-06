import type { MeasurementConnection, PhaseLimits } from '../../src/features/speed-test/candidate-measurement.ts'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { candidate, downloadSource, fakeClock } from '../speed-test-measurement/fixture.ts'

// 注入时钟是非单调的宿主时间轴（现役平台层就是 Date.now）。回拨一旦漏检，
// 节流判据 `at - readingAt < 间隔` 恒为真导致实时读数永久停摆，前跳则让
// `deadlineMs - now()` 立刻为负、把正在传输的方向判成超时。这组用例钉住两种情形
// 都按计时失败收口，而不是让轮次停在运行态或伪造成功结果。
interface ControlProbe {
  readonly identity: RoundIdentity
  done: (reading: { readonly validEnd: true, readonly elapsedMs: number }) => void
}

interface PhaseProbe {
  readonly direction: 'download' | 'upload'
  readonly limits: PhaseLimits
  done: (fact: unknown) => void
}

function rig(input: { deadlineMs?: number } = {}) {
  const inner = fakeClock(1_000)
  const clock = {
    now: inner.now,
    calendarNow: () => 1_700_000_000_000 + inner.now(),
    schedule: inner.schedule,
  }
  const station = candidate()
  const probes: ControlProbe[] = []
  const phases: PhaseProbe[] = []
  const adapter: V1MeasurementAdapter = {
    authorize: () => 'rollback-fingerprint',
    control({ identity }) {
      let settle!: (reading: { readonly validEnd: true, readonly elapsedMs: number }) => void
      const result = new Promise<{ readonly validEnd: true, readonly elapsedMs: number }>(resolve => settle = resolve)
      probes.push({ identity, done: settle })
      return { result, cancel() {} }
    },
    open(): MeasurementConnection {
      const phase = (direction: 'download' | 'upload') => (limits: PhaseLimits) => {
        let settle!: (fact: unknown) => void
        const result = new Promise<unknown>(resolve => settle = resolve)
        phases.push({ direction, limits, done: settle })
        return { result, cancel() {} }
      }
      return { download: phase('download'), upload: phase('upload'), close() {} }
    },
  }
  const batch = {
    download: downloadSource(),
    snapshotVersion: 'rollback-snapshot',
    measurementRound: 'rollback-round',
    deadlineMs: input.deadlineMs ?? 31_000,
    candidates: [station],
  }
  const session = createV1RoundSession({
    clock,
    createRoundId: () => 'rollback-round',
    readIpHintConsent: () => false,
    readConnection: async () => 'wifi',
    subscribeConnection: () => () => {},
    readCandidates: () => ({ result: Promise.resolve({ kind: 'ready' as const, batch }), cancel() {} }),
    adapterFor: id => id === station.adapterId ? adapter : undefined,
  })
  return {
    session,
    probes,
    phases,
    advance: inner.advance,
    rollback: (ms: number) => inner.advance(-ms),
    pending: inner.pending,
  }
}

type Rig = ReturnType<typeof rig>

function liveReading(r: Rig) {
  const state = r.session.getState()
  return state.status === 'running' ? state.reading : undefined
}

async function startThroughSelection(r: Rig) {
  const handle = r.session.startRound()
  assert.ok(handle)
  await setImmediate()
  const selection = r.probes[0]!
  r.advance(11)
  selection.done({ ...selection.identity, validEnd: true, elapsedMs: 11 })
  await setImmediate()
  return handle
}

async function latencySample(r: Rig, index: number, elapsedMs: number) {
  const probe = r.probes[index]!
  r.advance(elapsedMs)
  probe.done({ ...probe.identity, validEnd: true, elapsedMs })
  await setImmediate()
}

// 走完选点与三次延迟采样，停在下载阶段开头。
async function throughLatency(r: Rig) {
  const handle = await startThroughSelection(r)
  for (const [index, ms] of [11, 28, 34].entries()) {
    await latencySample(r, index + 1, ms)
  }
  assert.equal(r.session.getState().status, 'running')
  return handle
}

function downloadPhase(r: Rig) {
  const phase = r.phases.find(entry => entry.direction === 'download')
  assert.ok(phase, 'download phase should have started')
  return phase
}

test('下载阶段时钟回拨：本轮以计时失败终止，实时读数不会永久停在旧值', async () => {
  const r = rig()
  const handle = await throughLatency(r)
  const download = downloadPhase(r)
  // 先建立一个满一秒的窗口，让仪表盘拿到读数。
  download.limits.onProgress?.(32_768, 100)
  r.advance(1_000)
  download.limits.onProgress?.(65_536, 1_100)
  assert.ok((liveReading(r) ?? 0) > 0)

  // 回拨 400ms：窗口增量变负，不设防的上报会被当成有效速率。
  r.rollback(400)
  download.limits.onProgress?.(98_304, 1_200)

  const outcome = await handle.result
  assert.equal(outcome.status, 'stopped')
  assert.equal(outcome.reason, 'timing')
  // 状态机终止而不是让读数继续更新：运行态消失、兜底定时器已撤、可以重新起测。
  assert.equal(r.session.getState().status, 'stopped')
  assert.equal(liveReading(r), undefined)
  assert.equal(r.session.canStart(), true)
  assert.equal(r.pending(), 0)

  // 收尾之后到达的分块上报来自已结束的轮次，不能把状态改回运行态。
  download.limits.onProgress?.(98_304, 900)
  assert.equal(r.session.getState().status, 'stopped')
})

test('延迟采样结算前时钟回拨：本轮以计时失败终止', async () => {
  const r = rig()
  const handle = await startThroughSelection(r)
  const probe = r.probes[1]!
  r.advance(11)
  // 结算时刻早于采样起点：`elapsedMs <= now - started` 这条有效性判据必须先被单调性挡住，
  // 否则回拨只会被当成一次无效采样，本轮以 protocol 结束并丢掉时延阶段。
  r.rollback(12)
  probe.done({ ...probe.identity, validEnd: true, elapsedMs: 11 })

  const outcome = await handle.result
  assert.equal(outcome.status, 'stopped')
  assert.equal(outcome.reason, 'timing')
  assert.equal(r.session.getState().status, 'stopped')
  assert.equal(r.session.canStart(), true)
  assert.equal(r.pending(), 0)
})

test('时钟前跳越过批次截止：仍以超时结束，不产生成功结果', async () => {
  const r = rig({ deadlineMs: 5_000 })
  const handle = await throughLatency(r)
  downloadPhase(r)
  // 前跳跨过 batch.deadlineMs：只剩一个方向的传输不可能再补齐双向有效事实。
  r.advance(6_000)

  const outcome = await handle.result
  assert.equal(outcome.status, 'stopped')
  assert.equal(outcome.reason, 'timeout')
  assert.equal(r.session.getState().status, 'stopped')
  assert.equal(r.session.canStart(), true)
  assert.equal(r.pending(), 0)
})
