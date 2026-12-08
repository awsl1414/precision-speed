import type { ReportingBinding, ReportingCredential, SaveBody, SaveOperation, ScopedResponse } from '../../src/features/result-reporting/contracts.ts'
import type { SpeedTestDependencies } from '../../src/features/speed-test/contracts.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import type { CandidateResponse } from '../../src/platform/speed-test/candidate-source-v1.ts'
import type { TrustedReporting } from '../../src/platform/speed-test/reporting.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createSpeedHistory, provenanceScopeKey } from '../../src/features/history/index.ts'
import { composeV1SpeedTest } from '../../src/platform/speed-test/home-v1.ts'
import { REPORTING_READING_LIMITS } from '../../src/platform/speed-test/reporting.ts'

// 这组用例走真实组合层（首页 -> 轮次 -> 上报工厂），只把宿主传输与身份换成合成端口。
// 不使用冻结候选夹具：节点、时钟和读数全部固定在本文件，验证「测速成功后会真的上报」这条链路。
const ORIGIN = 'https://hub.example.invalid'
const APP_KEY = 'ps-a'
const APP_ID = '00000000-0000-4000-8000-000000000001'
const DEPLOYMENT = 'fixture-deploy'
const CLOCK_BASE = 1_795_000_000_000
const ROUND_ID = 'd0000000-0000-4000-8000-000000000001'
const METHOD_ID = 'speedtest-cn-v3'
const NODE_ID = 'site-a'
const FINGERPRINT = 'fixture-endpoint-fingerprint'
const SNAPSHOT = 'fixture-snapshot-1'
const COMPLETED_LATENCY_MS = 28
// 三次正式往返 [28, 34, 19] 取最小值：中位数会得 28，末样本会得 19。
const REPORTED_LATENCY_MS = 19

const candidateBody = {
  version: 1,
  snapshotVersion: SNAPSHOT,
  asOfMs: CLOCK_BASE,
  expiresAtMs: CLOCK_BASE + 60_000,
  // 下载源与 candidates 同级，由 Hub 按部署配置选定；候选上不再有 downloadUrl。
  // `source` 显式标出协议族，客户端按它分派（直链 Range 分段 / 节点 size）。
  download: { url: 'https://files.fixture.invalid/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso', source: 'direct' },
  candidates: [{
    id: NODE_ID,
    label: '测试节点 A',
    operator: 'fixture-op',
    province: '广东',
    city: '深圳',
    adapterId: METHOD_ID,
    socketUrl: 'wss://speed.fixture.invalid/ws',
    uploadUrl: 'https://speed.fixture.invalid/upload',
    control: { kind: 'socket' },
    budget: {
      selectionMaxMs: 1_200,
      selectionMaxRequests: 1,
      downloadMaxMs: 10_000,
      uploadMaxMs: 10_000,
      downloadMaxBytes: 10_000_000_000,
      uploadMaxBytes: 1_000_000_000,
      totalMaxBytes: 11_000_000_000,
    },
    expiresAtMs: CLOCK_BASE + 60_000,
  }],
}

const appliedReceipt = {
  action: 'save',
  key: ROUND_ID,
  outcome: 'applied',
  appliedAtMs: CLOCK_BASE + 2_000,
  result: {
    resultId: 'd0000000-0000-4000-8000-000000000003',
    resultRevision: 'fixture-result-1',
    retainedUntilMs: CLOCK_BASE + 86_400_000,
    comparisonKey: 'fixture-comparison-key',
  },
}

type Connection = Awaited<ReturnType<SpeedTestDependencies['readConnection']>>

function json(value: unknown): CandidateResponse {
  return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer }
}

function pending<T>() {
  let done!: (value: T) => void
  const result = new Promise<T>(resolve => done = resolve)
  return { result, done }
}

/** 合成上报端口：只记录组合层交给它的调用了什么，不接触 Hub。 */
function reportRig(kind: 'guest' | 'member' = 'member') {
  const scope = {
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    appId: APP_ID,
    subjectKind: kind,
    subjectId: 'subject-a',
    credentialInstance: {},
    continuity: {},
  }
  const binding: ReportingBinding = {
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    appId: APP_ID,
    subjectKind: kind,
    subjectId: 'subject-a',
    policy: { maxSubmitAgeMs: 3_600_000, receiptWindowMs: 604_800_000 },
  }
  const credential: ReportingCredential = {
    scope,
    credentialExpiresAtMs: CLOCK_BASE + 86_400_000,
  }
  // 夹具同时给出「身份」与「凭证」两件东西：绑定在起测捕获，凭证在提交解析。
  const original = { scope, binding, credential }
  const writes: { operation: SaveOperation, body: SaveBody }[] = []
  const reads: string[] = []
  const reply = pending<ScopedResponse>()
  const listeners = new Set<() => void>()
  let currentBinding: ReportingBinding | undefined = binding
  let currentCredential: ReportingCredential | undefined = credential
  const accept = (operation: SaveOperation) => {
    assert.ok(currentCredential)
    assert.equal(operation.authorizeSend(currentCredential), true)
    // 同一动作只能经授权一次：重复调用必须被拒。
    assert.equal(operation.authorizeSend(currentCredential), false)
  }
  return {
    original,
    writes,
    reads,
    reply,
    /** 凭证层面的变化：撤销、过期、恢复。身份不变，本轮仍然是同一轮。 */
    setCredential: (next?: ReportingCredential) => currentCredential = next,
    /** 身份层面的变化：换号、换主体。起测绑定对不上就必须作废。 */
    setBinding: (next?: ReportingBinding) => currentBinding = next,
    invalidate() {
      for (const listener of listeners) {
        listener()
      }
    },
    listenerCount: () => listeners.size,
    port(now: () => number): TrustedReporting {
      return {
        appId: APP_ID,
        deployment: DEPLOYMENT,
        now,
        readBinding: () => currentBinding,
        async resolveCredential(target, deadlineMs) {
          if (!currentBinding || !currentCredential || deadlineMs <= now()) {
            return undefined
          }
          // 解析只按身份：绑定与凭证的主体对不上时由轮次自己拒绝出站。
          assert.equal(target.subjectId, currentBinding.subjectId)
          return currentCredential
        },
        lastReportingFailure: () => undefined,
        createSecureUuidV4: () => ROUND_ID,
        readSaveRegistration: (_, nodeId, methodId) => nodeId === NODE_ID && methodId === METHOD_ID ? REPORTING_READING_LIMITS : undefined,
        resolveApprovedMethod(bindingValue, fact) {
          assert.equal(bindingValue.subjectId, original.binding.subjectId)
          assert.equal(fact.nodeId, NODE_ID)
          assert.equal(fact.endpointFingerprint, FINGERPRINT)
          assert.equal(fact.measurementRound, 'hub-local-1')
          return METHOD_ID
        },
        subscribeInvalidation(invalidate) {
          listeners.add(invalidate)
          return () => {
            listeners.delete(invalidate)
          }
        },
        async save(operation, body) {
          if (!currentCredential) {
            throw new Error('reporting credential unavailable')
          }
          accept(operation)
          writes.push({ operation, body })
          return reply.result
        },
        async readSaveReceipt(operation) {
          if (!currentCredential) {
            throw new Error('reporting credential unavailable')
          }
          accept(operation)
          reads.push(operation.roundId)
          return { scope: currentCredential.scope, status: 200, body: appliedReceipt }
        },
        recordFailure() {},
      }
    },
  }
}

type Report = ReturnType<typeof reportRig>

function rig(report: Report) {
  let now = 0
  const timers = new Map<symbol, { at: number, fire: () => void }>()
  const clock = {
    now: () => now,
    calendarNow: () => CLOCK_BASE + Math.floor(now),
    schedule(delay: number, fire: () => void) {
      const key = Symbol('timer')
      timers.set(key, { at: now + delay, fire })
      return () => {
        timers.delete(key)
      }
    },
  }
  function advance(ms: number) {
    now += ms
    for (const [key, timer] of timers) {
      if (timer.at <= now) {
        timers.delete(key)
        timer.fire()
      }
    }
  }
  const connections: ReturnType<typeof pending<Connection>>[] = []
  const requests: ReturnType<typeof pending<CandidateResponse>>[] = []
  const calls: { phase: string, identity: Parameters<V1MeasurementAdapter['open']>[1], task: ReturnType<typeof pending<any>> }[] = []
  const adapter: V1MeasurementAdapter = {
    authorize: candidate => candidate.id === NODE_ID && candidate.adapterId === METHOD_ID ? FINGERPRINT : undefined,
    control({ identity, purpose }) {
      const task = pending<any>()
      calls.push({ phase: purpose, identity, task })
      return task
    },
    open(candidate, identity) {
      assert.equal(candidate.id, NODE_ID)
      // 稳定期预热与正式测量走同一个 `open` 入口，靠 `limits` 是否携带 `onProgress` 区分：
      // 候选层只给正式窗口挂实时上报入口。不能用字节额度分：预热的安全帽随配置时长放大，
      // 可能比方向预算还大。
      const phase = (direction: 'download' | 'upload') => (limits: { onProgress?: unknown }) => {
        const task = pending<unknown>()
        const isWarmup = !('onProgress' in limits)
        calls.push({ phase: isWarmup ? `${direction}-warmup` : direction, identity, task })
        if (isWarmup) {
          // 预热只消耗流量、不产出读数；立刻回报，避免卡住后续正式阶段。
          queueMicrotask(() => task.done({
            ...identity,
            direction,
            validEnd: true,
            ...(direction === 'download'
              ? { effectiveBytes: 2 }
              : { serverReceivedBytes: 2, ackRound: identity.measurementRound }),
            elapsedMs: 1,
          }))
        }
        return task
      }
      return {
        download: phase('download'),
        upload: phase('upload'),
        close() {},
      }
    },
  }
  // 本机历史用真实实现加内存快照：验证「测量先写、回执后附加溯源」这条真实时序。
  let disk: unknown
  const localHistory = createSpeedHistory({
    read: () => disk,
    write(records) {
      disk = structuredClone(records)
    },
  })
  const composed = composeV1SpeedTest({
    origin: `${ORIGIN}/`,
    appKey: APP_KEY,
    idleClock: clock,
    localHistory,
    reporting: report.port(clock.calendarNow),
    readIpHintConsent: () => false,
    connection: {
      subscribeConnection: () => () => {},
      readConnection() {
        const task = pending<Connection>()
        connections.push(task)
        return task.result
      },
    },
    trusted: {
      clock,
      adapterFor: id => id === METHOD_ID ? adapter : undefined,
      candidates: {
        get() {
          const task = pending<CandidateResponse>()
          requests.push(task)
          return task
        },
      },
    },
  })
  return { ...composed, requests, connections, calls, advance, localHistory }
}

type Rig = ReturnType<typeof rig>

async function control(r: Rig, index: number, elapsedMs: number) {
  const call = r.calls[index]
  assert.ok(call)
  r.advance(elapsedMs)
  call.task.done({ ...call.identity, elapsedMs, validEnd: true })
  await setImmediate()
}

/** 跑完一轮完整测速：连接、候选、选点、三次时延、下载、上传。 */
async function runRound(r: Rig) {
  const result = r.home.start()
  await setImmediate()
  const connection = r.connections.at(-1)
  assert.ok(connection)
  connection.done('wifi')
  await setImmediate()
  const request = r.requests.at(-1)
  assert.ok(request)
  request.done(json(candidateBody))
  await setImmediate()
  for (const [index, elapsed] of [11, COMPLETED_LATENCY_MS, 34, 19].entries()) {
    await control(r, index, elapsed)
  }
  const download = r.calls.at(-1)
  assert.ok(download)
  assert.equal(download.phase, 'download')
  r.advance(1_000)
  download.task.done({ ...download.identity, direction: 'download', validEnd: true, effectiveBytes: 64_000, elapsedMs: 1_000 })
  await setImmediate()
  const upload = r.calls.at(-1)
  assert.ok(upload)
  assert.equal(upload.phase, 'upload')
  r.advance(1_000)
  upload.task.done({ ...upload.identity, direction: 'upload', validEnd: true, serverReceivedBytes: 128_000, elapsedMs: 1_000, ackRound: upload.identity.measurementRound })
  await setImmediate()
  const outcome = await result
  assert.equal(outcome?.status, 'succeeded')
  return outcome
}

test('R01: 测速成功后台自动上报一次，正文只有 summary 与 intent:"auto"', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  assert.equal(report.writes.length, 1)
  const [write] = report.writes
  assert.ok(write)
  assert.equal(write.operation.roundId, ROUND_ID)
  assert.deepEqual(Object.keys(write.body), ['summary', 'intent'])
  assert.equal(write.body.intent, 'auto')
  assert.deepEqual(write.body.summary, {
    nodeId: NODE_ID,
    methodId: METHOD_ID,
    completedAtMs: CLOCK_BASE + 2_092,
    downloadBps: 512_000,
    uploadBps: 1_024_000,
    latencyMs: REPORTED_LATENCY_MS,
  })
  assert.equal(r.reporting.status(), 'sending')
  // 同一原键只允许多一次在途写意向：本机围栏只会保留一份已发出的保存。
  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt })
  await setImmediate()
  assert.equal(r.reporting.status(), 'confirmed')
  assert.equal(report.writes.length, 1)
})

test('R02: 换号触发失效，迟到的原轮回执不被采用', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  assert.equal(r.reporting.status(), 'sending')
  assert.equal(report.listenerCount(), 1)

  // 换号：会话广播失效，上报工厂同步作废本轮。
  report.setBinding({ ...report.original.binding, subjectId: 'subject-b' })
  report.invalidate()
  assert.equal(r.reporting.status(), 'local-only')

  // 迟到的 201 已应用回执不能复活旧轮。
  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt })
  await setImmediate()
  assert.equal(r.reporting.status(), 'local-only')
  await r.reporting.checkReceipt()
  assert.deepEqual(report.reads, [])
  assert.equal(report.writes.length, 1)
})

test('R03: 部署关停上报时报告 disabled，不重发也不查回执', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  report.reply.done({ scope: report.original.scope, status: 200, body: { outcome: 'disabled' } })
  await setImmediate()
  assert.equal(r.reporting.status(), 'disabled')
  // 首页必须显示本轮未保存到远端，而不是静默成功。
  assert.equal(r.home.getSnapshot().reporting, 'disabled')
  await r.reporting.checkReceipt()
  assert.deepEqual(report.reads, [])
  assert.equal(report.writes.length, 1)
})

test('R04: 游客主体同样上报，不因主体类型在本端被拦', async () => {
  const report = reportRig('guest')
  assert.equal(report.original.scope.subjectKind, 'guest')
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  assert.equal(report.writes.length, 1)
  assert.equal(report.writes[0]?.body.intent, 'auto')
  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt })
  await setImmediate()
  assert.equal(r.reporting.status(), 'confirmed')
})

const expectedScope = provenanceScopeKey({
  deployment: DEPLOYMENT,
  apiTarget: ORIGIN,
  appId: APP_ID,
  subjectKind: 'member',
  subjectId: 'subject-a',
})

/** 本轮唯一一条本机记录：测量成功即写，随后只有确认回执才会附加溯源。 */
function localRecord(r: Rig) {
  const history = r.localHistory.list()
  assert.equal(history.status, 'ready')
  const records = history.status === 'ready' ? history.value : []
  assert.equal(records.length, 1)
  const [record] = records
  assert.ok(record)
  assert.equal(record.source, 'v1-local')
  return record
}

test('R05: 保存回执确认后，本机记录持久带上私存事实与原始读数', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  // 回执到达前本机记录已写入，但不带任何远端标识。
  assert.equal(localRecord(r).remote, undefined)

  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt })
  await setImmediate()
  assert.equal(r.reporting.status(), 'confirmed')

  const record = localRecord(r)
  assert.deepEqual(record.remote, {
    resultId: appliedReceipt.result.resultId,
    resultRevision: appliedReceipt.result.resultRevision,
    comparisonKey: appliedReceipt.result.comparisonKey,
    retainedUntilMs: appliedReceipt.result.retainedUntilMs,
    summary: {
      nodeId: NODE_ID,
      methodId: METHOD_ID,
      completedAtMs: CLOCK_BASE + 2_092,
      downloadBps: 512_000,
      uploadBps: 1_024_000,
      latencyMs: REPORTED_LATENCY_MS,
    },
    scope: expectedScope,
  })
  // 溯源与记录同一次快照落盘：重新构造实例仍能读出同一份绑定。
  assert.deepEqual(createSpeedHistory({ read: () => structuredClone([record]), write() {} }).list(), {
    status: 'ready',
    value: [record],
  })
})

test('R06: 部署关停上报时只保留本机读数，不写溯源', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  report.reply.done({ scope: report.original.scope, status: 200, body: { outcome: 'disabled' } })
  await setImmediate()
  assert.equal(r.reporting.status(), 'disabled')
  assert.equal(localRecord(r).remote, undefined)
})

test('R07: 保存失败回到待确认时不写溯源，本机读数仍在', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  report.reply.done({ scope: report.original.scope, status: 503, body: { error: 'unavailable' } })
  await setImmediate()
  assert.equal(r.reporting.status(), 'pending')
  assert.equal(localRecord(r).remote, undefined)
  assert.equal(r.home.getSnapshot().state.status, 'succeeded')
})

test('R08: 上报超时（无回执且授权到期）不绑定溯源，也不补写占位值', async () => {
  const report = reportRig()
  const r = rig(report)
  await runRound(r)
  await setImmediate()
  assert.equal(r.reporting.status(), 'sending')
  // 回执始终没回来，越过凭据到期后本轮放弃上报。
  r.advance(2 * 24 * 60 * 60 * 1_000)
  assert.equal(r.reporting.status(), 'local-only')
  report.reply.done({ scope: report.original.scope, status: 201, body: appliedReceipt })
  await setImmediate()
  assert.equal(r.reporting.status(), 'local-only')
  assert.equal(localRecord(r).remote, undefined)
})
