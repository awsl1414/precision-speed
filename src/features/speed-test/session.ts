import type { RankedCandidate } from './candidates.ts'
import type {
  ConnectionType,
  EgressHint,
  SpeedTestCandidate,
  SpeedTestChannel,
  SpeedTestDependencies,
  SpeedTestLatencySample,
  SpeedTestListener,
  SpeedTestMeasuredResult,
  SpeedTestMetrics,
  SpeedTestNetworkType,
  SpeedTestOutcome,
  SpeedTestPhase,
  SpeedTestRequest,
  SpeedTestRequestContext,
  SpeedTestSession,
  SpeedTestState,
  SpeedTestStopReason,
  SpeedTestThroughputSample,
} from './contracts.ts'
import { applicableCandidates, compareNodeIds, rankCandidates, snapshotCandidates } from './candidates.ts'
import {
  CONNECTION_LIMIT_MS,
  DOWNLOAD_PROBE_BYTES,
  failureReason,
  FORMAL_SAMPLE_LIMIT_MS,
  formalSampleBytes,
  getSpeedTestTrafficLimits,
  latencyMedian,
  PING_LIMIT_MS,
  PROBE_LIMIT_MS,
  ROUND_LIMIT_MS,
  SpeedTestError,
  throughputMbps,
  throughputSampleMbps,
  UPLOAD_PROBE_BYTES,
} from './measurement.ts'

interface Round {
  readonly id: string
  readonly deadline: number
  readonly outcome: Promise<SpeedTestOutcome>
  readonly resolve: (outcome: SpeedTestOutcome) => void
  readonly pending: Map<() => void, () => void>
  lastTime: number
  seq: number
  sealed: boolean
  completed: Partial<SpeedTestMetrics>
  clearDeadline?: () => void
  unsubscribeConnection?: () => void
}

const EGRESS_LIMIT_MS = 1_200
const NODE_PING_LIMIT_MS = 1_200
const NODE_PROBE_WINDOW_MS = 3_000
const NODE_PROBE_BATCH_SIZE = 2
const UNKNOWN_EGRESS: EgressHint = { province: null, carrier: null }

function invoke(callback?: () => void): void {
  try {
    callback?.()
  }
  catch {
    // 清理和外部订阅回调的异常不能阻止轮次收尾或其他订阅者收到状态。
  }
}

export function createSpeedTest(deps: SpeedTestDependencies): SpeedTestSession {
  const { clock } = deps
  const listeners = new Set<SpeedTestListener>()
  let state: SpeedTestState = { status: 'idle' }
  let active: Round | undefined

  function publish(next: SpeedTestState): void {
    state = next
    for (const listener of [...listeners]) {
      if (state !== next) {
        break
      }
      if (listeners.has(listener)) {
        invoke(() => listener(next))
      }
    }
  }

  async function notifySuccess(result: SpeedTestMeasuredResult): Promise<void> {
    try {
      await deps.onSuccess?.(result)
    }
    catch {
      // 历史接入负责保存失败的反馈，测量的成功状态不依赖写入。
    }
  }

  function finish(round: Round, outcome: SpeedTestOutcome): void {
    if (round.sealed) {
      return
    }
    round.sealed = true
    state = outcome
    invoke(round.clearDeadline)
    for (const clearTimer of round.pending.values()) {
      clearTimer()
    }
    invoke(round.unsubscribeConnection)
    for (const cancel of round.pending.keys()) {
      cancel()
    }
    active = undefined
    round.resolve(outcome)
    publish(outcome)
    if (outcome.status === 'succeeded') {
      void notifySuccess(outcome.result)
    }
  }

  function stop(round: Round, reason: SpeedTestStopReason): void {
    finish(round, { status: 'stopped', roundId: round.id, reason, completed: round.completed })
  }

  function checkTime(round: Round): number {
    if (round.sealed) {
      throw new SpeedTestError('aborted')
    }
    const now = clock.now()
    if (!Number.isFinite(now) || !Number.isFinite(round.lastTime) || now < round.lastTime) {
      throw new SpeedTestError('timing')
    }
    if (now >= round.deadline) {
      throw new SpeedTestError('timeout')
    }
    round.lastTime = now
    return now
  }

  function interrupt(round: Round, reason: SpeedTestStopReason): void {
    try {
      checkTime(round)
      stop(round, reason)
    }
    catch (error) {
      stop(round, failureReason(error, 'timing'))
    }
  }

  function waitFor<T>(
    round: Round,
    maxMs: number,
    open: (timeoutMs: number) => SpeedTestRequest<T>,
    onTimeout: 'stop' | 'fallback' = 'stop',
    until = round.deadline,
  ): Promise<T> {
    const now = checkTime(round)
    const deadline = Math.min(now + maxMs, until, round.deadline)
    const timeoutMs = deadline - now
    if (timeoutMs <= 0) {
      return Promise.reject(new SpeedTestError('timeout'))
    }
    return new Promise<T>((resolve, reject) => {
      let request: SpeedTestRequest<T> | undefined
      let unschedule: (() => void) | undefined

      function clearTimer(): void {
        const clear = unschedule
        unschedule = undefined
        invoke(clear)
      }

      function release(cancel: () => void): void {
        round.pending.delete(cancel)
        clearTimer()
      }

      function cancelPending(reason: 'aborted' | 'timeout' = 'aborted'): void {
        release(cancelPending)
        invoke(() => request?.abort())
        reject(new SpeedTestError(reason))
      }

      function expire(): void {
        if (round.sealed || !round.pending.has(cancelPending)) {
          return
        }
        if (onTimeout === 'stop') {
          interrupt(round, 'timeout')
          return
        }
        try {
          checkTime(round)
        }
        catch (error) {
          stop(round, failureReason(error, 'timing'))
          return
        }
        cancelPending('timeout')
      }

      function settle(complete: () => void): void {
        if (round.sealed || !round.pending.has(cancelPending)) {
          return
        }
        try {
          if (checkTime(round) >= deadline) {
            expire()
            return
          }
        }
        catch (error) {
          stop(round, failureReason(error, 'timing'))
          return
        }
        release(cancelPending)
        complete()
      }

      round.pending.set(cancelPending, clearTimer)
      try {
        unschedule = clock.schedule(timeoutMs, expire)
        if (!round.pending.has(cancelPending)) {
          clearTimer()
          return
        }
        request = open(timeoutMs)
        void request.promise.then(
          value => settle(() => resolve(value)),
          error => settle(() => reject(error)),
        )
        if (!round.pending.has(cancelPending)) {
          invoke(() => request?.abort())
        }
      }
      catch (error) {
        settle(() => reject(error))
      }
    })
  }

  function showProgress(
    round: Round,
    phase: SpeedTestPhase,
    reading: number | null,
    completed = round.completed,
  ): void {
    checkTime(round)
    round.completed = completed
    publish({ status: 'running', roundId: round.id, phase, reading, completed })
  }

  function send<T>(
    round: Round,
    maxMs: number,
    open: (context: SpeedTestRequestContext) => SpeedTestRequest<T>,
    onTimeout: 'stop' | 'fallback' = 'stop',
    until = round.deadline,
  ): Promise<T> {
    return waitFor(round, maxMs, timeoutMs => open({
      roundId: round.id,
      seq: ++round.seq,
      timeoutMs,
    }), onTimeout, until)
  }

  async function selectNode(
    round: Round,
    candidates: readonly SpeedTestCandidate[],
    networkType: SpeedTestNetworkType,
  ): Promise<RankedCandidate> {
    const applicable = applicableCandidates(candidates, networkType)
    if (applicable.length === 0) {
      throw new SpeedTestError('no-node')
    }

    showProgress(round, 'connecting', null)
    const { lookupEgress } = deps
    const hint = lookupEgress
      ? await send(round, EGRESS_LIMIT_MS, context => lookupEgress.call(deps, context), 'fallback').catch(() => UNKNOWN_EGRESS)
      : UNKNOWN_EGRESS
    const probeDeadline = checkTime(round) + NODE_PROBE_WINDOW_MS
    const ranked = rankCandidates(applicable, hint)

    for (let offset = 0; offset < ranked.length && checkTime(round) < probeDeadline; offset += NODE_PROBE_BATCH_SIZE) {
      const batch = ranked.slice(offset, offset + NODE_PROBE_BATCH_SIZE)
      const responses = await Promise.all(batch.map(async (candidate) => {
        try {
          const { elapsedMs } = await send(round, NODE_PING_LIMIT_MS, context => candidate.channel.ping(context), 'fallback', probeDeadline)
          return Number.isFinite(elapsedMs) && elapsedMs >= 0 ? { candidate, elapsedMs } : undefined
        }
        catch {
          return undefined
        }
      }))
      checkTime(round)
      const best = responses.filter(response => response !== undefined).sort((a, b) =>
        a.candidate.priority - b.candidate.priority || a.elapsedMs - b.elapsedMs || compareNodeIds(a.candidate.nodeId, b.candidate.nodeId),
      )[0]
      if (best) {
        return best.candidate
      }
    }
    throw new SpeedTestError('no-node')
  }

  async function measureLatency(round: Round, channel: SpeedTestChannel): Promise<number> {
    showProgress(round, 'latency', null)
    const samples: SpeedTestLatencySample[] = []
    let median = 0
    for (let i = 0; i < 3; i++) {
      const sample = await send(round, PING_LIMIT_MS, context => channel.ping(context))
      samples.push(sample)
      median = latencyMedian(samples)
      showProgress(round, 'latency', median)
    }
    return median
  }

  async function measureThroughput(
    round: Round,
    phase: 'download' | 'upload',
    probeBytes: number,
    totalBytes: number,
    open: (bytes: number, context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestThroughputSample>,
  ): Promise<number> {
    const probe = await send(round, PROBE_LIMIT_MS, context => open(probeBytes, context))
    showProgress(round, phase, throughputSampleMbps(probe, probeBytes))

    const bytes = formalSampleBytes(probe, totalBytes - probeBytes)
    const sample = await send(round, FORMAL_SAMPLE_LIMIT_MS, context => open(bytes, context))
    throughputSampleMbps(sample, bytes)
    const mbps = throughputMbps([probe, sample])
    showProgress(round, phase, mbps)
    return mbps
  }

  async function run(round: Round): Promise<void> {
    try {
      const clearDeadline = clock.schedule(round.deadline - checkTime(round), () => interrupt(round, 'timeout'))
      if (round.sealed) {
        invoke(clearDeadline)
        return
      }
      round.clearDeadline = clearDeadline
      let candidates: readonly SpeedTestCandidate[] = []
      let configurationFailure: SpeedTestStopReason | undefined
      try {
        candidates = snapshotCandidates(deps.readCandidates())
      }
      catch (error) {
        configurationFailure = failureReason(error, 'unconfigured')
      }
      checkTime(round)
      // 读取连接期间也占用当前轮次，避免公网自查与测速并发。
      publish({ status: 'running', roundId: round.id, phase: 'connecting', checkingConnection: true, reading: null, completed: round.completed })
      checkTime(round)
      const unsubscribe = deps.subscribeConnection((type) => {
        interrupt(round, type === 'offline' ? 'offline' : 'network-changed')
      })
      if (round.sealed) {
        invoke(unsubscribe)
        return
      }
      round.unsubscribeConnection = unsubscribe

      const networkType: ConnectionType = await waitFor(round, CONNECTION_LIMIT_MS, () => ({
        promise: deps.readConnection(),
        abort: () => {},
      }), 'fallback').catch(() => 'unknown' as const)
      checkTime(round)

      if (networkType === 'offline') {
        stop(round, 'offline')
        return
      }
      if (configurationFailure) {
        stop(round, configurationFailure)
        return
      }
      const { channel, nodeId, label: nodeLabel, methodId } = await selectNode(round, candidates, networkType)
      const channelId = channel.id
      const limits = getSpeedTestTrafficLimits(networkType)
      const latencyMs = await measureLatency(round, channel)
      showProgress(round, 'download', null, { latencyMs })
      const downloadMbps = await measureThroughput(
        round,
        'download',
        DOWNLOAD_PROBE_BYTES,
        limits.downloadBytes,
        (bytes, context) => channel.download(bytes, context),
      )
      showProgress(round, 'upload', null, { latencyMs, downloadMbps })
      const uploadMbps = await measureThroughput(
        round,
        'upload',
        UPLOAD_PROBE_BYTES,
        limits.uploadBytes,
        (bytes, context) => channel.upload(bytes, context),
      )

      checkTime(round)
      const completedAt = clock.calendarNow()
      checkTime(round)
      if (!Number.isFinite(completedAt)) {
        throw new SpeedTestError('timing')
      }
      const result: SpeedTestMeasuredResult = {
        id: round.id,
        channelId,
        nodeId,
        nodeLabel,
        methodId,
        latencyMs,
        downloadMbps,
        uploadMbps,
        completedAt,
        networkType,
      }
      finish(round, { status: 'succeeded', roundId: round.id, result })
    }
    catch (error) {
      stop(round, failureReason(error, 'network'))
    }
  }

  function start(): Promise<SpeedTestOutcome> {
    if (active) {
      return active.outcome
    }

    const startedAt = clock.now()
    let resolve!: Round['resolve']
    const outcome = new Promise<SpeedTestOutcome>((settle) => {
      resolve = settle
    })
    const round: Round = {
      id: deps.createRoundId(),
      lastTime: startedAt,
      deadline: startedAt + ROUND_LIMIT_MS,
      seq: 0,
      sealed: false,
      completed: {},
      pending: new Map(),
      outcome,
      resolve,
    }
    active = round
    void run(round)
    return outcome
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start,
    cancel() {
      if (active) {
        interrupt(active, 'cancelled')
      }
    },
    onAppHide() {
      if (active) {
        interrupt(active, 'background')
      }
    },
  }
}
