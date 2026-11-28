import type { createSpeedTestHome } from '../../features/speed-test/home/session.ts'
import type {
  ConnectionType,
  SpeedTestChannel,
  SpeedTestClock,
  SpeedTestNetworkType,
  SpeedTestOutcome,
  SpeedTestRequest,
  SpeedTestStopped,
  SpeedTestStopReason,
} from '../../features/speed-test/index.ts'
import type { SpeedTestQualification } from './manifest.ts'
import type { QualificationSample } from './transport.ts'
import { HttpRequestFailure } from './http-response.ts'

type Home = ReturnType<typeof createSpeedTestHome>
type HomeSnapshot = ReturnType<Home['getSnapshot']>
type SmallOutcome = SpeedTestStopped | { readonly status: 'samples-verified', readonly roundId: string }
interface SmallRun {
  readonly roundId: string
  readonly promise: Promise<SmallOutcome>
  readonly stop: (reason: SpeedTestStopReason) => void
}

const SMALL_SAMPLE_DEADLINE_MS = 10_000

export interface QualificationEvidence {
  readonly version: 1
  readonly revision: string
  readonly nodeId: string
  readonly profile: SpeedTestQualification['profile']
  readonly phase: 'samples' | 'round'
  readonly startedAt: number
  readonly elapsedMs: number
  readonly networkType: ConnectionType | undefined
  readonly samples: readonly QualificationSample[]
  readonly outcome: SmallOutcome | SpeedTestOutcome
  readonly preflight?: QualificationEvidence
}

interface QualificationDependencies {
  readonly clock: SpeedTestClock
  readonly createRoundId: () => string
  readonly readConnection: () => Promise<ConnectionType>
  readonly subscribeConnection: (onChange: (type: ConnectionType) => void) => () => void
  readonly report: (evidence: QualificationEvidence) => void
}

export function createQualificationHome(
  home: Home,
  { clock, createRoundId, readConnection, subscribeConnection, report }: QualificationDependencies,
  { revision, node, profile }: SpeedTestQualification,
  smallSamples: SpeedTestChannel,
  samples: QualificationSample[],
) {
  let activeSmall: SmallRun | undefined
  let activeFull: Promise<SpeedTestOutcome> | undefined
  let checked: { networkType: SpeedTestNetworkType, evidence: QualificationEvidence } | undefined
  let unsubscribe: (() => void) | undefined
  const listeners = new Set<(snapshot: HomeSnapshot) => void>()

  function getSnapshot(): HomeSnapshot {
    if (activeSmall) {
      return { state: { status: 'running', phase: 'connecting', roundId: activeSmall.roundId, reading: null, completed: {} } }
    }
    return home.getSnapshot()
  }

  function publish() {
    const snapshot = getSnapshot()
    for (const listener of listeners) {
      listener(snapshot)
    }
  }

  home.subscribe(publish)

  function clearNetworkCheck() {
    checked = undefined
    unsubscribe?.()
    unsubscribe = undefined
  }

  function invalidate(reason: SpeedTestStopReason) {
    clearNetworkCheck()
    activeSmall?.stop(reason)
  }

  function reportAttempt(
    phase: 'samples' | 'round',
    startedAt: number,
    networkType: ConnectionType | undefined,
    outcome: SmallOutcome | SpeedTestOutcome,
    preflight?: QualificationEvidence,
  ) {
    if (outcome.status === 'stopped' && outcome.reason === 'background') {
      return
    }
    const evidence: QualificationEvidence = {
      version: 1,
      revision,
      nodeId: node.nodeId,
      profile,
      phase,
      startedAt,
      elapsedMs: clock.now() - startedAt,
      networkType: outcome.status === 'succeeded' ? outcome.result.networkType : networkType,
      samples: [...samples],
      outcome,
      ...(preflight && { preflight }),
    }
    if (outcome.status === 'samples-verified' && networkType && networkType !== 'offline') {
      checked = { networkType, evidence }
    }
    report(evidence)
  }

  function startSamples(): Promise<SmallOutcome> {
    const roundId = createRoundId()
    const startedAt = clock.now()
    let connection: ConnectionType | undefined
    let pending: SpeedTestRequest<unknown> | undefined
    let resolve!: (outcome: SmallOutcome) => void
    let clearDeadline: (() => void) | undefined
    const promise = new Promise<SmallOutcome>((settle) => {
      resolve = settle
    })

    function finish(outcome: SmallOutcome) {
      if (activeSmall?.roundId !== roundId) {
        return
      }
      activeSmall = undefined
      clearDeadline?.()
      pending?.abort()
      if (outcome.status === 'stopped') {
        clearNetworkCheck()
      }
      resolve(outcome)
      reportAttempt('samples', startedAt, connection, outcome)
      publish()
    }

    const run: SmallRun = {
      roundId,
      promise,
      stop: reason => finish({ status: 'stopped', roundId, reason, completed: {} }),
    }
    samples.length = 0
    activeSmall = run
    clearDeadline = clock.schedule(SMALL_SAMPLE_DEADLINE_MS, () => run.stop('timeout'))
    const stop = subscribeConnection(type => invalidate(type === 'offline' ? 'offline' : 'network-changed'))
    if (activeSmall !== run) {
      stop()
      return promise
    }
    unsubscribe = stop
    publish()

    async function measure() {
      try {
        connection = await readConnection()
        if (activeSmall !== run) {
          return
        }
        if (connection === 'offline') {
          run.stop('offline')
          return
        }
        if ((connection === 'wifi' ? 'wifi' : 'conservative') !== profile) {
          run.stop('no-node')
          return
        }

        const context = (seq: number, maxMs: number) => ({
          roundId,
          seq,
          timeoutMs: Math.min(maxMs, SMALL_SAMPLE_DEADLINE_MS - (clock.now() - startedAt)),
        })
        for (const open of [
          () => smallSamples.ping(context(1, 1_200)),
          () => smallSamples.download(1024, context(2, 2_000)),
          () => smallSamples.download(2048, context(3, 2_000)),
          () => smallSamples.upload(1024, context(4, 2_000)),
        ]) {
          if (activeSmall !== run) {
            return
          }
          const request = open()
          pending = request
          if (activeSmall !== run) {
            request.abort()
          }
          await request.promise
          pending = undefined
        }
        finish({ status: 'samples-verified', roundId })
      }
      catch (error) {
        run.stop(error instanceof HttpRequestFailure ? error.kind : 'network')
      }
    }
    void measure()
    return promise
  }

  function start() {
    const active = activeFull ?? activeSmall?.promise
    if (active) {
      return active
    }
    if (!checked) {
      return startSamples()
    }
    const startedAt = clock.now()
    const { networkType, evidence } = checked
    samples.length = 0
    const attempt = home.start()
    activeFull = attempt
    void attempt.then((outcome) => {
      activeFull = undefined
      reportAttempt('round', startedAt, networkType, outcome, evidence)
    })
    return attempt
  }

  return {
    getSnapshot,
    subscribe(listener: (snapshot: HomeSnapshot) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start,
    cancel() {
      activeSmall?.stop('cancelled')
      home.cancel()
    },
    onAppHide() {
      invalidate('background')
      home.onAppHide()
    },
  }
}
