import type { RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'
import type { SpeedTestClock, SpeedTestDependencies } from '../../features/speed-test/contracts.ts'
import type { V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'
import type { CandidateResponse } from './candidate-source-v1.ts'
import { createV1RoundSession } from '../../features/speed-test/home/v1-round.ts'
import { createV1HomeView } from '../../features/speed-test/home/v1-view.ts'
import { readHttpsOrigin } from './candidate-dto-v1.ts'
import { createCandidateSourceV1 } from './candidate-source-v1.ts'

export interface AnonymousCandidatePort {
  readonly get: (input: {
    readonly url: string
    readonly maxResponseBytes: number
    readonly deadlineMs: number
  }) => RoundOperation<CandidateResponse>
}

interface QualifiedPorts {
  readonly clock: SpeedTestClock
  readonly candidates: AnonymousCandidatePort
  readonly adapterFor: (id: string) => V1MeasurementAdapter | undefined
}

interface HomeInputs {
  readonly origin: unknown
  readonly appKey: unknown
  readonly connection: Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'>
  readonly idleClock: SpeedTestClock
  readonly readIpHintConsent: () => boolean
  readonly trusted?: QualifiedPorts
}

export function composeV1SpeedTest(input: HomeInputs) {
  const { trusted, appKey } = input
  const origin = readHttpsOrigin(input.origin)
  const readCandidates = origin && typeof appKey === 'string' && appKey.length <= 63
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(appKey)?.[0] === appKey && trusted
    ? createCandidateSourceV1({
        clock: trusted.clock,
        appKey,
        requestLimitMs: 2_000,
        isSupportedAdapter: id => trusted.adapterFor(id) !== undefined,
        request: ({ path, maxResponseBytes, deadlineMs }) => trusted.candidates.get({ url: `${origin}${path}`, maxResponseBytes, deadlineMs }),
      })
    : undefined
  let roundSequence = 0
  const session = createV1RoundSession({
    ...input.connection,
    clock: trusted?.clock ?? input.idleClock,
    createRoundId: () => `hub-local-${++roundSequence}`,
    readIpHintConsent: input.readIpHintConsent,
    ...(readCandidates ? { readCandidates } : {}),
    adapterFor: id => trusted?.adapterFor(id),
  })
  return { home: createV1HomeView(session), startRound: session.startRound }
}
