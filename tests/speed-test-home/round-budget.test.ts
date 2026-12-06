import type { CandidateBatch, RoundCandidate, RoundIdentity, RoundOperation } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  CANDIDATE_REQUEST_LIMIT_MS,
  CONFIGURED_WARMUP_MS,
  LATENCY_SAMPLE_COUNT,
  PRE_MEASUREMENT_BUDGET_MS,
  PRE_MEASUREMENT_LIMIT_MS,
  ROUND_MARGIN_MS,
  roundBudgetMs,
  SELECTION_WINDOW_MS,
  warmupCapBytes,
} from '../../src/features/speed-test/candidate-round-contract.ts'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { CONNECTION_LIMIT_MS, PING_LIMIT_MS } from '../../src/features/speed-test/measurement.ts'
import { downloadSource } from '../speed-test-measurement/fixture.ts'

/*
 * 一轮的墙钟上限必须由各阶段上限推导，不能写死。写死 30 秒时，前序阶段（读连接、候选请求、
 * 选点、三次延迟）每多花一秒，都是从上传的窗口里扣的：真机上表现为「上行只测了六七秒」，
 * 最坏还会在整轮截止处把已经拿到的上传读数判成超时丢掉。
 *
 * 这组用例钉住两件事：
 * 1. 推导关系本身（前序阶段上限之和 + 双向名义窗口 + 余量）；
 * 2. 前序阶段把自身预算全部用满时，上传仍拿到完整的 10 秒窗口，而且整轮不会提前终止。
 * 3. 前序阶段超出整轮预算时在发任何吞吐请求之前明确判超时，不产出被截短窗口的「有效」读数。
 * 4. 稳定期是时间窗：字节额度只是安全帽，正常链路上预热由生效的预热时长结束。
 */

const DOWNLOAD_MAX_MS = 10_000
const UPLOAD_MAX_MS = 10_000
const snapshotVersion = 'budget-snapshot'
const endpointFingerprint = 'budget-fingerprint'
const measurementRound = 'budget-round'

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
  const result = new Promise<T>(resolve => done = resolve)
  return { result, done, cancel() {} }
}

function station(): RoundCandidate {
  const endpoint = (scheme: 'wss' | 'https', path: string) => ({
    url: `${scheme}://node-budget.example.invalid:51090${path}`,
    hostname: 'node-budget.example.invalid',
    explicitPort: 51090,
    effectivePort: 51090,
  })
  return {
    id: 'budget-node',
    label: '预算节点',
    operator: null,
    province: null,
    city: null,
    adapterId: 'speedtest-cn-v3',
    socket: endpoint('wss', '/ws'),
    control: { kind: 'socket' },
    upload: endpoint('https', '/upload'),
    budget: {
      selectionMaxMs: 1_200,
      selectionMaxRequests: 1,
      downloadMaxMs: DOWNLOAD_MAX_MS,
      uploadMaxMs: UPLOAD_MAX_MS,
      downloadMaxBytes: 10_000_000_000,
      uploadMaxBytes: 1_000_000_000,
      totalMaxBytes: 11_000_000_000,
    },
  }
}

interface PhaseCall {
  // 稳定期预热按 `download-warmup` / `upload-warmup` 单列，与正式窗口分开记录。
  readonly direction: 'download' | 'upload' | 'download-warmup' | 'upload-warmup'
  readonly limits: { readonly deadlineMs: number, readonly maxBytes: number }
  readonly done: (fact: unknown) => void
}

interface ProbeCall {
  readonly purpose: 'selection' | 'latency'
  readonly deadlineMs: number
  readonly done: (reading: unknown) => void
}

function rig() {
  const clock = fakeClock()
  const phases: PhaseCall[] = []
  const probes: ProbeCall[] = []
  const batch: CandidateBatch = {
    measurementRound,
    snapshotVersion,
    // 批次有效期取远未来，让整轮预算（由 Hub 预算推导）成为唯一约束。
    deadlineMs: clock.now() + 600_000,
    download: downloadSource(),
    candidates: [station()],
  }
  const adapter: V1MeasurementAdapter = {
    authorize: () => endpointFingerprint,
    control({ purpose, deadlineMs }): RoundOperation<never> {
      const task = pending<never>()
      probes.push({ purpose, deadlineMs, done: task.done })
      return task as RoundOperation<never>
    },
    open() {
      // 稳定期预热与正式窗口走同一个 `open` 入口，靠 `onProgress` 区分：候选层只给正式窗口
      // 挂实时上报入口。不能靠字节额度分——安全帽随预热时长放大后，它可能比方向预算还大。
      const phase = (direction: 'download' | 'upload') => (limits: { readonly deadlineMs: number, readonly maxBytes: number }) => {
        // 预热窗口不携带 `onProgress`：候选层只给正式窗口挂实时上报入口，据此区分两者。
        const warmup = !('onProgress' in limits)
        if (warmup) {
          // 预热不产出读数，直接给一个已结算的事实，让正式窗口从稳定期之后起算。
          const fact = {
            direction,
            validEnd: true,
            ...(direction === 'download'
              ? { effectiveBytes: 1 }
              : { serverReceivedBytes: 1, ackRound: measurementRound }),
            elapsedMs: 1,
          }
          let settled = false
          phases.push({ direction: `${direction}-warmup`, limits, done: () => {} })
          return {
            result: {
              then(onFulfilled: (value: never) => unknown) {
                if (!settled) {
                  settled = true
                  return Promise.resolve(onFulfilled(fact as never))
                }
                return Promise.resolve()
              },
            } as unknown as Promise<never>,
            cancel() {},
          }
        }
        const task = pending<never>()
        phases.push({ direction, limits, done: task.done })
        return task as RoundOperation<never>
      }
      return { download: phase('download'), upload: phase('upload'), close() {} }
    },
  }
  // 前序两个阶段由用例决定耗时：它们各自的上限由整轮预算覆盖，起步就结算的话
  // 测不出「用满预算后上传还剩多少窗口」。
  const connection = pending<never>()
  const candidates = pending<never>()
  const session = createV1RoundSession({
    clock,
    createRoundId: () => measurementRound,
    readIpHintConsent: () => false,
    readConnection: async () => 'wifi',
    subscribeConnection: () => () => {},
    readCandidates: () => candidates as RoundOperation<never>,
    adapterFor: () => adapter,
  })
  return {
    clock,
    session,
    phases,
    probes,
    resolveConnection: () => connection.done(undefined as never),
    resolveCandidates: () => candidates.done({ kind: 'ready' as const, batch } as never),
  }
}

function identity(): RoundIdentity {
  return { snapshotVersion, endpointFingerprint, measurementRound, download: downloadSource() }
}

function reading(elapsedMs: number) {
  return { ...identity(), validEnd: true as const, elapsedMs }
}

async function flush() {
  for (let index = 0; index < 8; index++) {
    await setImmediate()
  }
}

// 把前序阶段按各自上限跑满：连接 CONNECTION_LIMIT_MS、候选请求 CANDIDATE_REQUEST_LIMIT_MS、
// 选点 SELECTION_WINDOW_MS、三次正式延迟各 PING_LIMIT_MS - 50。
async function exhaustPreMeasurement(r: ReturnType<typeof rig>) {
  const handle = r.session.startRound()
  assert.ok(handle)
  await flush()
  r.clock.advance(CONNECTION_LIMIT_MS - 50)
  r.resolveConnection()
  await flush()
  r.clock.advance(CANDIDATE_REQUEST_LIMIT_MS - 100)
  r.resolveCandidates()
  await flush()
  const selection = r.probes.filter(probe => probe.purpose === 'selection')
  assert.ok(selection.length > 0)
  r.clock.advance(SELECTION_WINDOW_MS - 50)
  for (const probe of selection) {
    probe.done(reading(40))
  }
  await flush()
  // 三次正式延迟是串行的：每结算一次才会发出下一次。
  for (let index = 0; index < LATENCY_SAMPLE_COUNT; index++) {
    const probe = r.probes.filter(entry => entry.purpose === 'latency')[index]
    assert.ok(probe, `第 ${index + 1} 次延迟采样应已发出`)
    r.clock.advance(PING_LIMIT_MS - 50)
    probe.done(reading(40))
    await flush()
  }
  return handle
}

test('整轮预算 = 前序阶段上限之和 + 双向稳定期 + 双向名义窗口 + 余量', () => {
  // 每一项都必须等于该阶段实际生效的上限；改阶段上限时漏改这里会让整轮截止小于各阶段之和。
  assert.equal(
    PRE_MEASUREMENT_BUDGET_MS,
    CONNECTION_LIMIT_MS + CANDIDATE_REQUEST_LIMIT_MS + SELECTION_WINDOW_MS + LATENCY_SAMPLE_COUNT * PING_LIMIT_MS,
  )
  assert.equal(PRE_MEASUREMENT_BUDGET_MS, 11_700)
  assert.equal(PRE_MEASUREMENT_LIMIT_MS, PRE_MEASUREMENT_BUDGET_MS + ROUND_MARGIN_MS)

  // Hub 默认预算下的整轮上限：11.7 + 1.5 + 1.5 + 10 + 10 + 6 = 40.7 秒。
  // 稳定期独立计入，它不从任一方向的测量窗口里扣。
  assert.equal(
    roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }),
    PRE_MEASUREMENT_BUDGET_MS + 2 * CONFIGURED_WARMUP_MS + DOWNLOAD_MAX_MS + UPLOAD_MAX_MS + ROUND_MARGIN_MS,
  )
  assert.equal(roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }), 40_700)

  // 关键不变式：前序阶段与两个稳定期都满额之后，两个方向各自仍能拿到完整的名义窗口。
  assert.ok(roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS })
    >= PRE_MEASUREMENT_BUDGET_MS + 2 * CONFIGURED_WARMUP_MS + DOWNLOAD_MAX_MS + UPLOAD_MAX_MS)

  // 稳定期部分取生效的预热配置值：配置 3000 ms 时整轮上限比默认值大 3000 ms（两个方向各 +1500）。
  assert.equal(
    roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }, 3_000),
    roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }) + 2 * (3_000 - CONFIGURED_WARMUP_MS),
  )
  assert.equal(roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }, 3_000), 43_700)
})

test('前序阶段用满自身预算后，上传仍拿到完整 10 秒窗口且整轮不提前终止', async () => {
  const r = rig()
  const handle = await exhaustPreMeasurement(r)

  // 前序阶段满额耗尽后先进入稳定期预热，再进正式下载窗口；两者都是单列的阶段。
  const warmup = r.phases.find(entry => entry.direction === 'download-warmup')
  assert.ok(warmup, '前序阶段结束后应先进入下载稳定期')
  // 稳定期用独立的时间窗，不占用方向测量窗口。
  assert.equal(warmup.limits.deadlineMs - r.clock.now(), CONFIGURED_WARMUP_MS)
  // 字节额度是安全帽而不是时间窗的替代：它必须远大于该时长内高速链路真实能收到的字节，
  // 才不会像旧的 512 KiB 那样把 1.5 秒预热压缩成 14 毫秒。
  assert.equal(warmup.limits.maxBytes, warmupCapBytes(CONFIGURED_WARMUP_MS))
  await flush()

  const download = r.phases.find(entry => entry.direction === 'download')
  assert.ok(download, '稳定期结束后应进入正式下载窗口')
  // 下载窗口不受前序阶段与稳定期影响。
  assert.equal(download.limits.deadlineMs - r.clock.now(), DOWNLOAD_MAX_MS)

  // 下载跑满它的窗口后结算：上传的窗口从这一刻起算，必须还是完整的 10 秒。
  r.clock.advance(DOWNLOAD_MAX_MS)
  download.done({ ...identity(), direction: 'download', validEnd: true, effectiveBytes: 8_000_000, elapsedMs: DOWNLOAD_MAX_MS })
  await flush()

  const upload = r.phases.find(entry => entry.direction === 'upload')
  assert.ok(upload, '下载结算后应进入上传')
  assert.equal(upload.limits.deadlineMs - r.clock.now(), UPLOAD_MAX_MS)
  assert.equal(r.session.getState().status, 'running')

  // 上传同样跑满 10 秒后结算，本轮判定成功：两个方向都有读数。
  r.clock.advance(UPLOAD_MAX_MS)
  upload.done({ ...identity(), direction: 'upload', validEnd: true, serverReceivedBytes: 900_000, elapsedMs: UPLOAD_MAX_MS, ackRound: measurementRound })
  await flush()

  const outcome = await handle.result
  assert.equal(outcome.status, 'succeeded')
  assert.equal(outcome.status === 'succeeded' && outcome.result.downloadMbps, 8_000_000 * 8 / (DOWNLOAD_MAX_MS * 1000))
  assert.equal(outcome.status === 'succeeded' && outcome.result.uploadMbps, 900_000 * 8 / (UPLOAD_MAX_MS * 1000))
})

test('前序阶段超出整轮预算时明确判超时，不发任何吞吐请求', async () => {
  const r = rig()
  const handle = r.session.startRound()
  assert.ok(handle)
  await flush()
  r.resolveConnection()
  await flush()
  // 候选响应晚到：剩余整轮预算已经装不下两个方向各一个名义窗口。
  r.clock.advance(roundBudgetMs({ downloadMaxMs: DOWNLOAD_MAX_MS, uploadMaxMs: UPLOAD_MAX_MS }) - DOWNLOAD_MAX_MS - UPLOAD_MAX_MS + 100)
  r.resolveCandidates()
  await flush()

  const outcome = await handle.result
  assert.equal(outcome.status, 'stopped')
  assert.equal(outcome.status === 'stopped' && outcome.reason, 'timeout')
  assert.equal(r.phases.length, 0, '不应打开任何吞吐阶段')
})
