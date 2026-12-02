import type { createLocalSpeedHistory } from '../../features/history/index.ts'
import type { ReportingPorts, ReportingRound, ReportingScope } from '../../features/result-reporting/contracts.ts'
import type { SpeedTestClock, SpeedTestDependencies } from '../../features/speed-test/contracts.ts'
import type { V1Completion, V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'
import type { AnonymousHubGet } from './anonymous-hub.ts'
import type { CandidateResponse } from './candidate-source-v1.ts'
import { createOriginalRoundReporting } from '../../features/result-reporting/original-round.ts'
import { createV1RoundSession } from '../../features/speed-test/home/v1-round.ts'
import { createV1HomeView } from '../../features/speed-test/home/v1-view.ts'
import { readHttpsOrigin } from '../hub/origin.ts'
import { isHubAppKey } from './anonymous-hub.ts'
import { createCandidateSourceV1 } from './candidate-source-v1.ts'

export type AnonymousCandidatePort = AnonymousHubGet<CandidateResponse>

interface QualifiedPorts {
  readonly clock: SpeedTestClock
  readonly candidates: AnonymousCandidatePort
  readonly adapterFor: (id: string) => V1MeasurementAdapter | undefined
}

interface TrustedReporting extends Omit<ReportingPorts, 'startMeasurement'> {
  readonly appId: string
  readonly deployment: string
  readonly resolveApprovedMethod: (scope: ReportingScope, completion: V1Completion) => string | undefined
  readonly subscribeInvalidation: (invalidate: () => void) => () => void
}

interface HomeInputs {
  readonly origin: unknown
  readonly appKey: unknown
  readonly connection: Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'>
  readonly idleClock: SpeedTestClock
  readonly readIpHintConsent: () => boolean
  readonly trusted?: QualifiedPorts
  readonly localHistory?: Pick<ReturnType<typeof createLocalSpeedHistory>, 'saveV1Completion' | 'onDeleted'>
  readonly reporting?: TrustedReporting
}

export function composeV1SpeedTest(input: HomeInputs) {
  const { trusted, appKey } = input
  const origin = readHttpsOrigin(input.origin)
  // 可信端口由运行时在门控通过后一次性注入；候选源只在这里按解析结果拼地址，
  // 不再自检门控。可信候选源是上报端口的唯一来源。
  const readCandidates = trusted && origin && isHubAppKey(appKey)
    ? createCandidateSourceV1({
        clock: trusted.clock,
        appKey,
        requestLimitMs: 2_000,
        isSupportedAdapter: id => trusted.adapterFor(id) !== undefined,
        request: ({ path, maxResponseBytes, deadlineMs }) => trusted.candidates.get({ url: `${origin}${path}`, maxResponseBytes, deadlineMs }),
      })
    : undefined
  const { localHistory } = input
  let roundSequence = 0
  const session = createV1RoundSession({
    ...input.connection,
    clock: trusted?.clock ?? input.idleClock,
    createRoundId: () => `hub-local-${++roundSequence}`,
    readIpHintConsent: input.readIpHintConsent,
    ...(readCandidates ? { readCandidates } : {}),
    adapterFor: id => trusted?.adapterFor(id),
    ...(localHistory && {
      retainCompletion: (fact: V1Completion) => localHistory.saveV1Completion({
        source: 'v1-local',
        nodeId: fact.nodeId,
        nodeLabel: fact.nodeLabel,
        networkType: fact.networkType,
        completedAt: fact.completedAtMs,
        latencyMs: fact.latencyMs,
        downloadMbps: fact.download.bytes * 8 / (fact.download.elapsedMs * 1000),
        uploadMbps: fact.upload.bytes * 8 / (fact.upload.elapsedMs * 1000),
      }),
    }),
  })
  const port = readCandidates ? input.reporting : undefined
  let invalidate: (() => void) | undefined
  let started: ReturnType<typeof session.startRound>
  let currentReport: ReportingRound | undefined
  let starting = false
  // 首页视图在下方创建；起测完成回调经这个钩子标记上报关闭，避免引用尚未初始化的常量。
  let markReportingDisabled: (() => void) | undefined
  const reporter = port && createOriginalRoundReporting({
    now: () => port.now(),
    createSecureUuidV4: () => port.createSecureUuidV4(),
    readSaveRegistration: (...args) => port.readSaveRegistration(...args),
    save: (...args) => port.save(...args),
    readSaveReceipt: operation => port.readSaveReceipt(operation),
    readAuthorization() {
      const authorization = port.readAuthorization()
      const scope = authorization?.scope
      return scope && scope.apiTarget === origin && scope.appId === port.appId && scope.deployment === port.deployment ? authorization : undefined
    },
    startMeasurement(generation, readOriginalScope) {
      const handle = started = session.startRound()
      const result = (async () => {
        const fact = await handle?.completion
        const scope = fact && readOriginalScope()
        const methodId = fact && scope && port.resolveApprovedMethod(scope, fact)
        return fact && methodId
          ? { kind: 'qualified' as const, generation, nodeId: fact.nodeId, methodId, completedAtMs: fact.completedAtMs, latencyMs: fact.latencyMs, download: fact.download, upload: fact.upload }
          : { kind: 'not-qualified' as const }
      })()
      return { result, cancel: () => handle?.cancel() }
    },
  })

  function startRound() {
    if (starting) {
      return started
    }
    if (!session.canStart() || !reporter || !invalidate) {
      return session.startRound()
    }
    starting = true
    started = undefined
    try {
      const report = currentReport = reporter.startRound()
      void report.localResult.then(() => report.dispatch().then(() => {
        // 远端未开启成绩保存时 Hub 返回 disabled 且不落库；必须让首页显示明确状态，而不是静默成功。
        if (report.status().kind === 'disabled' && currentReport === report) {
          markReportingDisabled?.()
        }
      }))
      return started
    }
    finally {
      starting = false
      started = undefined
    }
  }

  function bindInvalidation() {
    if (port && reporter && !invalidate) {
      try {
        invalidate = port.subscribeInvalidation(reporter.invalidateAuthorization)
      }
      catch {
        // 缺少同步失效通知时仍可测速，但不允许本轮私存。
      }
    }
  }

  function stopReporting() {
    const unbind = invalidate
    invalidate = undefined
    currentReport = undefined
    try {
      unbind?.()
    }
    catch {
      // 解绑失败也不能恢复原轮权限。
    }
  }

  bindInvalidation()
  const home = createV1HomeView({
    ...session,
    startRound,
    onPageShow() {
      session.onPageShow()
      bindInvalidation()
    },
    onPageUnload() {
      reporter?.invalidateAuthorization()
      session.onPageUnload()
      stopReporting()
    },
    onAppHide() {
      reporter?.invalidateAuthorization()
      session.onAppHide()
      stopReporting()
    },
  })
  markReportingDisabled = home.markReportingDisabled
  localHistory?.onDeleted((id) => {
    session.forgetLocalResult(id)
    home.forgetLocalResult(id)
  })
  return {
    home,
    startRound,
    reporting: {
      status: () => currentReport?.status().kind ?? 'local-only' as const,
      checkReceipt: () => currentReport?.checkReceipt(),
    },
  }
}
