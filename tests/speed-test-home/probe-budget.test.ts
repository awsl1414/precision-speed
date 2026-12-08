import type { CandidateBatch, RoundCandidate, RoundOperation } from '../../src/features/speed-test/candidate-round-contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'

/*
 * 线上首页选点走 `createV1RoundSession`，本文件直接驱动该会话，不经对账夹具，
 * 因此无夹具环境也会真实执行。钉住两件事：
 * 1. Hub 批次最多 6 条，但并发探测数由 `probeCandidateLimit` 决定，多出的候选不发探测；
 * 2. 探测共享一个窗口（普通 1200 ms、弱网 2000 ms），未结算的探测随窗口裁切，
 *    首屏等待不随接收条数增长。
 */
const snapshotVersion = 'snap-1'
const endpointFingerprint = 'fp-1'
const measurementRound = 'round-1'

function fakeClock() {
  let now = 0
  const timers = new Map<symbol, { at: number, fire: () => void }>()
  return {
    now: () => now,
    calendarNow: () => 1_700_000_000_000 + now,
    schedule(delay: number, fire: () => void) {
      const key = Symbol('timer')
      timers.set(key, { at: now + delay, fire })
      return () => {
        timers.delete(key)
      }
    },
    advance(ms: number) {
      now += ms
      for (const [key, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(key)
          timer.fire()
        }
      }
    },
  }
}

function pending<T>() {
  let done!: (value: T) => void
  let cancellations = 0
  const result = new Promise<T>(resolve => done = resolve)
  return {
    result,
    done,
    cancel() { cancellations++ },
    get cancellations() { return cancellations },
  }
}

type ControlCall = ReturnType<typeof pending<unknown>> & { purpose: string, candidateId: string, deadlineMs: number }

function candidate(index: number): RoundCandidate {
  const hostname = `node-${index}.example.invalid`
  return {
    id: `cand-${index}`,
    label: `候选 ${index}`,
    operator: '联通',
    province: '江苏',
    city: '南京',
    adapterId: 'speedtest-cn-v3',
    socket: { url: `wss://${hostname}/ws`, hostname, explicitPort: null, effectivePort: 443 },
    control: { kind: 'socket' },
    budget: {
      selectionMaxMs: 2_000,
      selectionMaxRequests: 1,
      downloadMaxMs: 10_000,
      uploadMaxMs: 10_000,
      downloadMaxBytes: 10_000_000_000,
      uploadMaxBytes: 1_000_000_000,
      totalMaxBytes: 11_000_000_000,
    },
  }
}

function session(connection: 'wifi' | '4g' | '3g' | 'unknown', calls: ControlCall[]) {
  const clock = fakeClock()
  const batch: CandidateBatch = {
    measurementRound,
    snapshotVersion,
    deadlineMs: 30_000,
    candidates: Array.from({ length: 6 }, (_, index) => candidate(index)),
  }
  const created = createV1RoundSession({
    clock,
    createRoundId: () => measurementRound,
    readConnection: async () => connection,
    subscribeConnection: () => () => {},
    readIpHintConsent: () => false,
    readCandidates: () => ({ result: Promise.resolve({ kind: 'ready' as const, batch }), cancel() {} }),
    adapterFor: () => ({
      authorize: () => endpointFingerprint,
      open() {
        throw new Error('选点阶段不应打开吞吐连接')
      },
      control(input): RoundOperation<{ validEnd: true, elapsedMs: number, snapshotVersion: string, endpointFingerprint: string, measurementRound: string }> {
        const task = pending<never>() as ControlCall
        task.purpose = input.purpose
        task.candidateId = input.candidate.id
        task.deadlineMs = input.deadlineMs
        calls.push(task)
        return task as never
      },
    }),
  })
  return { clock, created }
}

async function flush() {
  for (let index = 0; index < 6; index++) {
    await setImmediate()
  }
}

function reading(elapsedMs: number) {
  return { validEnd: true as const, elapsedMs, snapshotVersion, endpointFingerprint, measurementRound }
}

for (const [connection, expected, windowMs] of [['wifi', 5, 1_200], ['4g', 5, 1_200], ['3g', 2, 2_000], ['unknown', 2, 2_000]] as const) {
  test(`${connection}: 6 条候选只并发探测 ${expected} 条，共享 ${windowMs} ms 窗口`, async () => {
    const calls: ControlCall[] = []
    const { clock, created } = session(connection, calls)
    const handle = created.startRound()
    assert.ok(handle)
    await flush()

    assert.equal(calls.length, expected)
    assert.deepEqual(calls.map(call => call.purpose), Array.from({ length: expected }).fill('selection'))
    assert.deepEqual(calls.map(call => call.deadlineMs), Array.from({ length: expected }).fill(windowMs))

    clock.advance(20)
    for (const call of calls.slice(0, 2)) {
      call.done(reading(20))
    }
    await flush()

    // 普通档还有三条未结算的探测：窗口到期前不能进入正式延迟阶段。弱网两条都已结算，直接进入延迟。
    assert.equal(calls.filter(call => call.purpose === 'latency').length, expected === 5 ? 0 : 1)
    clock.advance(windowMs - 20)
    await flush()
    for (const call of calls.filter(call => call.purpose === 'selection').slice(2)) {
      assert.equal(call.cancellations, 1)
    }

    const latency = calls.filter(call => call.purpose === 'latency')
    assert.ok(latency.length > 0)
    // 平手取 Hub 顺序里的第一条。
    assert.equal(latency[0].candidateId, 'cand-0')
    // 正式延迟从选点结束那一刻起算，不把整个探测窗口都记在第一次延迟上。
    assert.equal(latency[0].deadlineMs, (expected === 5 ? windowMs : 20) + 2_500)

    created.cancel()
    assert.equal((await handle.result)?.status, 'stopped')
  })
}
