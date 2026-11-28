import type {
  ConnectionType,
  SpeedTestChannel,
  SpeedTestDependencies,
  SpeedTestLatencySample,
  SpeedTestListener,
  SpeedTestMetrics,
  SpeedTestOutcome,
  SpeedTestPhase,
  SpeedTestRequest,
  SpeedTestRequestContext,
  SpeedTestResult,
  SpeedTestSession,
  SpeedTestState,
  SpeedTestStopReason,
  SpeedTestThroughputSample,
} from './contracts.ts'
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
  lastTime: number
  seq: number
  sealed: boolean
  completed: Partial<SpeedTestMetrics>
  clearDeadline?: () => void
  unsubscribeConnection?: () => void
  cancelPending?: () => void
}

type ChannelSelection
  = | { channel: SpeedTestChannel, id: string }
    | { reason: SpeedTestStopReason }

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

  async function notifySuccess(result: SpeedTestResult): Promise<void> {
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
    invoke(round.unsubscribeConnection)
    invoke(round.cancelPending)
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
  ): Promise<T> {
    const now = checkTime(round)
    const timeoutMs = Math.min(maxMs, round.deadline - now)
    const deadline = now + timeoutMs
    return new Promise<T>((resolve, reject) => {
      let request: SpeedTestRequest<T> | undefined
      let clearTimer: (() => void) | undefined

      function release(): void {
        round.cancelPending = undefined
        invoke(clearTimer)
      }

      function cancelPending(): void {
        release()
        invoke(() => request?.abort())
        reject(new SpeedTestError('aborted'))
      }

      function expire(): void {
        if (round.cancelPending !== cancelPending) {
          return
        }
        if (onTimeout === 'stop') {
          interrupt(round, 'timeout')
          return
        }
        release()
        reject(new SpeedTestError('timeout'))
      }

      function settle(complete: () => void): void {
        if (round.cancelPending !== cancelPending) {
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
        release()
        complete()
      }

      round.cancelPending = cancelPending
      try {
        clearTimer = clock.schedule(timeoutMs, expire)
        request = open(timeoutMs)
        void request.promise.then(
          value => settle(() => resolve(value)),
          error => settle(() => reject(error)),
        )
        if (round.cancelPending !== cancelPending) {
          invoke(request.abort)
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
  ): Promise<T> {
    return waitFor(round, maxMs, timeoutMs => open({
      roundId: round.id,
      seq: ++round.seq,
      timeoutMs,
    }))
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

  function selectChannel(): ChannelSelection {
    try {
      const channel = deps.openChannel()
      const id = channel?.id
      return channel && id ? { channel, id } : { reason: 'unconfigured' }
    }
    catch (error) {
      return { reason: failureReason(error, 'unconfigured') }
    }
  }

  async function run(round: Round, selection: ChannelSelection): Promise<void> {
    try {
      round.clearDeadline = clock.schedule(round.deadline - checkTime(round), () => interrupt(round, 'timeout'))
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
      if ('reason' in selection) {
        stop(round, selection.reason)
        return
      }

      const { channel, id: channelId } = selection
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
      const result: SpeedTestResult = { id: round.id, channelId, latencyMs, downloadMbps, uploadMbps, completedAt, networkType }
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
      outcome,
      resolve,
    }
    active = round
    const selection = selectChannel()
    if (!round.sealed) {
      publish({ status: 'running', roundId: round.id, phase: 'connecting', reading: null, completed: round.completed })
      void run(round, selection)
    }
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
