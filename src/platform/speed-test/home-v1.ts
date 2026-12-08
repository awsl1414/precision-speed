import type { createLocalSpeedHistory, ResultProvenance } from '../../features/history/index.ts'
import type { ReportingRound } from '../../features/result-reporting/contracts.ts'
import type { SpeedTestClock, SpeedTestDependencies } from '../../features/speed-test/contracts.ts'
import type { V1Completion, V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'
import type { AnonymousHubGet } from './anonymous-hub.ts'
import type { CandidateResponse } from './candidate-source-v1.ts'
import type { TrustedReporting } from './reporting.ts'
import { provenanceScopeKey } from '../../features/history/index.ts'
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

interface HomeInputs {
  readonly origin: unknown
  readonly appKey: unknown
  readonly connection: Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'>
  readonly idleClock: SpeedTestClock
  readonly readIpHintConsent: () => boolean
  readonly trusted?: QualifiedPorts
  readonly localHistory?: Pick<ReturnType<typeof createLocalSpeedHistory>, 'saveV1Completion' | 'attachProvenance' | 'getRecord' | 'onDeleted'>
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
  const clock = trusted?.clock ?? input.idleClock
  let roundSequence = 0
  // 保存回执晚于本机记录到达，用测量轮次把两者对应起来：本机记录先写，回执到达后按 id 附加。
  const retainedRecords = new Map<string, string>()
  const session = createV1RoundSession({
    ...input.connection,
    clock,
    createRoundId: () => `hub-local-${++roundSequence}`,
    readIpHintConsent: input.readIpHintConsent,
    ...(readCandidates ? { readCandidates } : {}),
    adapterFor: id => trusted?.adapterFor(id),
    ...(localHistory && {
      retainCompletion: (fact: V1Completion) => {
        const saved = localHistory.saveV1Completion({
          source: 'v1-local',
          nodeId: fact.nodeId,
          nodeLabel: fact.nodeLabel,
          networkType: fact.networkType,
          completedAt: fact.completedAtMs,
          latencyMs: fact.latencyMs,
          downloadMbps: fact.download.bytes * 8 / (fact.download.elapsedMs * 1000),
          uploadMbps: fact.upload.bytes * 8 / (fact.upload.elapsedMs * 1000),
        })
        if (saved) {
          retainedRecords.set(fact.measurementRound, saved.id)
        }
        return saved
      },
    }),
  })
  const port = readCandidates ? input.reporting : undefined
  let invalidate: (() => void) | undefined
  let started: ReturnType<typeof session.startRound>
  let currentReport: ReportingRound | undefined
  let starting = false
  // 首页视图在下方创建；起测完成回调经这个钩子标记上报关闭，避免引用尚未初始化的常量。
  let markReportingDisabled: (() => void) | undefined
  let refreshResultFeedback: (() => void) | undefined
  const reporter = port && createOriginalRoundReporting({
    now: () => port.now(),
    createSecureUuidV4: () => port.createSecureUuidV4(),
    readSaveRegistration: (...args) => port.readSaveRegistration(...args),
    resolveCredential: (binding, deadlineMs) => port.resolveCredential(binding, deadlineMs),
    save: (...args) => port.save(...args),
    readSaveReceipt: operation => port.readSaveReceipt(operation),
    recordFailure: (kind, stage) => port.recordFailure(kind, stage),
    readFailure: () => port.readFailure(),
    readBinding() {
      const binding = port.readBinding()
      return binding && binding.apiTarget === origin && binding.appId === port.appId && binding.deployment === port.deployment
        ? binding
        : undefined
    },
    startMeasurement(generation, readOriginalBinding) {
      const handle = started = session.startRound()
      const result = (async () => {
        const fact = await handle?.completion
        const binding = fact && readOriginalBinding()
        const methodId = fact && binding && port.resolveApprovedMethod(binding, fact)
        return fact && methodId
          ? { kind: 'qualified' as const, generation, nodeId: fact.nodeId, methodId, completedAtMs: fact.completedAtMs, latencyMs: fact.latencyMs, download: fact.download, upload: fact.upload }
          : { kind: 'not-qualified' as const }
      })()
      return { result, cancel: () => handle?.cancel() }
    },
  })

  // `started` 由 `startMeasurement` 在 `reporter.startRound()` 内部同步赋值，
  // 但同一函数作用域的控制流分析看不到那次赋值，只能经访问器读到真实句柄。
  function measuredHandle() {
    return started
  }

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
      // `startMeasurement` 在 `startRound` 内同步执行，这里拿到的就是本轮测量的句柄。
      const handle = measuredHandle()
      void report.localResult.then(summary => report.dispatch().then(async () => {
        const status = report.status()
        // 远端未开启成绩保存时 Hub 返回 disabled 且不落库；必须让首页显示明确状态，而不是静默成功。
        if (status.kind === 'disabled' && currentReport === report) {
          markReportingDisabled?.()
        }
        // 无论结果如何都取走本轮的本机记录键，避免未确认的轮次在映射里留下残留。
        let fact: V1Completion | undefined
        if (handle) {
          fact = await handle.completion
        }
        const id = fact && retainedRecords.get(fact.measurementRound)
        if (fact) {
          retainedRecords.delete(fact.measurementRound)
        }
        // 只有确认保存的回执才能绑定：disabled、待确认、失败与超时都不写，也不补造占位值。
        if (status.kind !== 'confirmed' || !summary || !id || !localHistory) {
          // 提交阶段才解析凭证，所以「为什么没上报」在这里才最终确定（签发失败、超时、网络失败）：
          // 不重算一次，结果区会停在起测时的旧结论上。
          refreshResultFeedback?.()
          return
        }
        const provenance: ResultProvenance = {
          resultId: status.receipt.resultId,
          resultRevision: status.receipt.resultRevision,
          comparisonKey: status.receipt.comparisonKey,
          retainedUntilMs: status.receipt.retainedUntilMs,
          summary,
          scope: provenanceScopeKey(status.binding),
        }
        // 附加失败只是这条记录此后不可比较、不可公开，不影响本机读数，也不重试。
        if (localHistory.attachProvenance(id, provenance) === 'attached') {
          refreshResultFeedback?.()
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
  }, {
    // 公开入口只认持久绑定且保留期未过；作用域校验留在比较资格侧，公开详情本身还会经 Hub 复核。
    ...(localHistory && {
      readProvenance(id: string) {
        const read = localHistory.getRecord(id)
        if (read.status === 'read-failed' || !read.value || read.value.source !== 'v1-local' || !read.value.remote) {
          return undefined
        }
        const remote = read.value.remote
        return remote.retainedUntilMs > clock.calendarNow() ? remote : undefined
      },
    }),
    // 没有回执时一并交出原因分类：结果区要能说清是没登录、凭证过期、出口不可用还是网络失败。
    ...(port && { readReportingFailure: () => port.lastReportingFailure() }),
  })
  markReportingDisabled = home.markReportingDisabled
  refreshResultFeedback = home.refreshResultFeedback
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
