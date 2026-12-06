import type { MeasurementAdapter, PhaseLimits } from '../../src/features/speed-test/candidate-measurement.ts'
import type { CandidateBudget, RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { CONFIGURED_WARMUP_MS, WARMUP_MIN_BUDGET_BYTES, warmupCapBytes } from '../../src/features/speed-test/candidate-round-contract.ts'
import { candidate, downloadSource, fakeClock } from './fixture.ts'

/*
 * 稳定期预热是**时间窗**。适配器按 `{ deadlineMs, maxBytes }` 运行、两者先到者结束，所以一旦
 * 字节额度小于「该时长内真实能收到的字节」，时间窗就被架空：旧的 512 KiB 上限在 300 Mbps 上
 * 只有 14 ms，用户要求的 1.5 秒预热从未发生。
 *
 * 这组用例把适配器做成「按链路速率推进假时钟」的模拟器：预热在时间与安全帽之间先到者结束。
 * 300 Mbps 下它必须跑满生效的预热时长，只有在 20 Gbps 以上的异常链路上才由安全帽提前结束。
 */

const FINGERPRINT = 'warmup-fingerprint'
const ROUND = 'warmup-round'
const identity: RoundIdentity = Object.freeze({
  snapshotVersion: 'warmup-snapshot',
  endpointFingerprint: FINGERPRINT,
  measurementRound: ROUND,
  download: downloadSource(),
})

// 300 Mbps = 37 500 000 B/s = 37 500 B/ms。
const BYTES_PER_MS_300_MBPS = 300_000_000 / 8 / 1_000

const hubBudget: CandidateBudget = {
  selectionMaxMs: 1_200,
  selectionMaxRequests: 1,
  downloadMaxMs: 10_000,
  uploadMaxMs: 10_000,
  downloadMaxBytes: 10_000_000_000,
  uploadMaxBytes: 1_000_000_000,
  totalMaxBytes: 11_000_000_000,
}

interface Call {
  readonly kind: 'warmup' | 'phase'
  readonly direction: 'download' | 'upload'
  readonly limits: PhaseLimits
  readonly startedAt: number
}

interface RigOptions {
  readonly budget?: Partial<CandidateBudget>
  // 链路速率（B/ms）。预热与正式窗口都按它推进假时钟。
  readonly rateBytesPerMs?: number
  // 预热回执是否可信：false 模拟预热返回一个无法解析的事实，按 0 计。
  readonly warmupFact?: boolean
}

function rig(options: RigOptions = {}) {
  const clock = fakeClock(0)
  const calls: Call[] = []
  const rate = options.rateBytesPerMs ?? BYTES_PER_MS_300_MBPS
  const station = candidate({ budget: { ...hubBudget, ...options.budget } })
  const adapter: MeasurementAdapter = {
    authorize: () => FINGERPRINT,
    open(_candidate, round, opened) {
      // `open` 收到的额度就是该阶段自己的额度；正式窗口额外带 `onProgress`，
      // 候选层只给正式窗口挂实时上报入口，据此区分预热与正式窗口。
      const warm = !('onProgress' in opened)
      const phase = (direction: 'download' | 'upload') => (limits: PhaseLimits) => {
        const startedAt = clock.now()
        calls.push({ kind: warm ? 'warmup' : 'phase', direction, limits, startedAt })
        // 时间与字节额度先到者结束，与真实适配器的结算条件一致。
        const byTime = Math.max(0, limits.deadlineMs - startedAt)
        const byBytes = Math.ceil(limits.maxBytes / rate)
        const spendMs = Math.min(byTime, byBytes)
        clock.advance(spendMs)
        const bytes = Math.floor(spendMs * rate)
        const fact = warm && options.warmupFact === false
          ? { ...round, direction, validEnd: false, elapsedMs: spendMs }
          : {
              ...round,
              direction,
              validEnd: true,
              ...(direction === 'download'
                ? { effectiveBytes: Math.max(1, bytes) }
                : { serverReceivedBytes: Math.max(1, bytes), ackRound: round.measurementRound }),
              elapsedMs: Math.max(1, spendMs),
            }
        return { result: Promise.resolve(fact), cancel() {} }
      }
      return { download: phase('download'), upload: phase('upload'), close() {} }
    },
  }
  const batch = {
    measurementRound: ROUND,
    snapshotVersion: identity.snapshotVersion,
    deadlineMs: clock.now() + 600_000,
    download: downloadSource(),
    candidates: [station],
  }
  const job = measureCandidate({ batch, candidateId: station.id, clock, adapterFor: () => adapter })
  return { clock, calls, job, batch }
}

function phaseCall(calls: readonly Call[], kind: Call['kind'], direction: Call['direction']) {
  const call = calls.find(entry => entry.kind === kind && entry.direction === direction)
  assert.ok(call, `应发出 ${kind} ${direction} 调用`)
  return call
}

test('300 Mbps 模拟链路的预热跑满配置时长，不由字节额度提前结束', async () => {
  const r = rig()
  await r.job.result

  const warmup = phaseCall(r.calls, 'warmup', 'download')
  // 时间截止就是生效的预热配置值（这里是默认 1.5 秒），字节额度只是兜底安全帽。
  assert.equal(warmup.limits.deadlineMs - warmup.startedAt, CONFIGURED_WARMUP_MS)
  assert.equal(warmup.limits.maxBytes, warmupCapBytes(CONFIGURED_WARMUP_MS))
  // 预热阶段不挂实时上报入口：预热字节不计入读数，也不会落到仪表盘上。
  assert.equal('onProgress' in warmup.limits, false)

  // 预热实际持续了整整 1.5 秒；旧的 512 KiB 额度在同样链路上一到就结束，约 14 ms。
  const download = phaseCall(r.calls, 'phase', 'download')
  assert.equal(download.startedAt - warmup.startedAt, CONFIGURED_WARMUP_MS)
  const oldBugSpan = Math.floor(512 * 1024 / BYTES_PER_MS_300_MBPS)
  assert.equal(oldBugSpan, 13)
  assert.ok(download.startedAt - warmup.startedAt > oldBugSpan * 100)

  // 预热字节只从该方向预算里扣，正式窗口仍是完整的 10 秒名义窗口。
  const spent = CONFIGURED_WARMUP_MS * BYTES_PER_MS_300_MBPS
  assert.equal(spent, 56_250_000)
  assert.equal(download.limits.maxBytes, hubBudget.downloadMaxBytes - spent)
  assert.equal(download.limits.deadlineMs - download.startedAt, hubBudget.downloadMaxMs)
})

test('异常高速链路（40 Gbps）才由安全帽提前结束预热', async () => {
  const rate = 40_000_000_000 / 8 / 1_000
  const r = rig({ rateBytesPerMs: rate })
  await r.job.result

  const warmup = phaseCall(r.calls, 'warmup', 'download')
  const download = phaseCall(r.calls, 'phase', 'download')
  // 安全帽 3.75 GB 在 40 Gbps 上约 750 ms 用完，早于 1.5 秒的时间窗：这才是安全帽该起作用的场景。
  assert.equal(download.startedAt - warmup.startedAt, Math.ceil(warmupCapBytes(CONFIGURED_WARMUP_MS) / rate))
  assert.ok(download.startedAt - warmup.startedAt < CONFIGURED_WARMUP_MS)
})

test('方向预算撑不起预热时直接跳过，额度全留给正式窗口', async () => {
  // 默认夹具预算 64 KiB，低于预热的最低字节预算。
  const r = rig({ budget: { downloadMaxBytes: 65_536, uploadMaxBytes: 65_536, totalMaxBytes: 131_072 } })
  await r.job.result

  assert.equal(r.calls.filter(entry => entry.kind === 'warmup').length, 0)
  assert.ok(WARMUP_MIN_BUDGET_BYTES > 65_536)
  const download = phaseCall(r.calls, 'phase', 'download')
  assert.equal(download.limits.maxBytes, 65_536)
  assert.equal(download.limits.deadlineMs - download.startedAt, hubBudget.downloadMaxMs)
})

test('预热回执不可解析时按 0 计，正式窗口不因预热自身的问题缩水或判失败', async () => {
  const r = rig({ warmupFact: false })
  const outcome = await r.job.result

  const download = phaseCall(r.calls, 'phase', 'download')
  assert.equal(download.limits.maxBytes, hubBudget.downloadMaxBytes)
  // 预热失败不影响本轮：两个方向仍各自产出读数。
  assert.equal(outcome.kind === 'complete', true)
})
