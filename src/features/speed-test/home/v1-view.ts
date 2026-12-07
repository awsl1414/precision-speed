import type { ResultProvenance } from '../../history/index.ts'
import type { ReportingFailureKind } from '../../result-reporting/contracts.ts'
import type { SpeedTestResultFeedback } from '../ui/result-feedback.ts'
import type { createV1RoundSession, V1State } from './v1-round.ts'

interface HomeSnapshot {
  readonly state: V1State
  readonly display?: { readonly state: V1State }
  // 远端未开启成绩保存时 Hub 不保存本轮；首页据此显示明确状态，不把本机成功当成远端已保存。
  readonly reporting?: 'disabled'
  /**
   * 结果区反馈。只下发本轮真实拿到的事实：没有本机留存就是 `failed`，
   * 没有排行对比或公开结果时不构造对应字段，卡片据此不显示未发生的状态。
   */
  readonly resultFeedback?: SpeedTestResultFeedback
}

type Session = ReturnType<typeof createV1RoundSession>

/** 按本机记录 id 读出仍有效的保存回执绑定；没有绑定、已过保留期或作用域不是当前主体时返回 undefined。 */
export type ReadLocalProvenance = (id: string) => Pick<ResultProvenance, 'resultId'> | undefined

/** 读出本轮上报没成功的原因分类；未接入上报或本轮确实已保存时返回 undefined。 */
export type ReadReportingFailure = () => ReportingFailureKind | undefined

// 结果区反馈只描述当前显示的那一轮，避免新测速开始时把旧提示带到新结果上。
// 公开入口在成功态常驻：用户看不到这个功能，也就不知道需要登录才能公开（需求裁定）。
// 保存回执只决定能不能直接进公开预览：没有 `resultId` 时点击先登录，再由结果区说明缺口。
// 没有回执时一并下发原因分类：只留「没有保存回执」用户无法判断该登录、该重试还是该换网络。
function resultFeedback(
  state: V1State,
  readProvenance?: ReadLocalProvenance,
  readReportingFailure?: ReadReportingFailure,
): { resultFeedback?: SpeedTestResultFeedback } {
  if (state.status !== 'succeeded') {
    return {}
  }
  const retained = state.localHistory?.kind === 'retained' ? readProvenance?.(state.localHistory.id) : undefined
  const feedback: { -readonly [K in keyof SpeedTestResultFeedback]: SpeedTestResultFeedback[K] } = {
    roundId: state.roundId,
    canOpenPublicPreview: true,
  }
  if (state.localHistory) {
    feedback.history = state.localHistory.kind === 'retained' ? 'saved' : 'failed'
  }
  if (retained) {
    feedback.resultId = retained.resultId
  }
  else {
    const failure = readReportingFailure?.()
    if (failure) {
      feedback.reportingFailure = failure
    }
  }
  return { resultFeedback: feedback }
}

export function createV1HomeView(
  session: Pick<Session, 'getState' | 'subscribe' | 'startRound' | 'cancel' | 'onPageShow' | 'onPageUnload' | 'onAppHide'>,
  options: { readonly readProvenance?: ReadLocalProvenance, readonly readReportingFailure?: ReadReportingFailure } = {},
) {
  const { readProvenance, readReportingFailure } = options
  const listeners = new Set<(current: HomeSnapshot) => void>()
  let snapshot: HomeSnapshot = { state: session.getState(), ...resultFeedback(session.getState(), readProvenance, readReportingFailure) }
  // 只对返回 disabled 的那一轮标状态；新一轮起测后自然失效，不把旧轮提示带过去。
  let disabledRound: string | undefined
  function report(state: V1State): { reporting?: 'disabled' } {
    return state.status === 'succeeded' && state.roundId === disabledRound ? { reporting: 'disabled' } : {}
  }
  function publish(next: HomeSnapshot) {
    snapshot = next
    for (const listener of listeners) {
      if (snapshot !== next) {
        break
      }
      listener(next)
    }
  }
  function compose(state: V1State): HomeSnapshot {
    if (state.status === 'running' && (state.checkingConnection || state.waitingForCandidates)) {
      const display = snapshot.display ?? { state: snapshot.state }
      return { state, display, ...report(state), ...resultFeedback(display.state, readProvenance, readReportingFailure) }
    }
    return { state, ...report(state), ...resultFeedback(state, readProvenance, readReportingFailure) }
  }
  session.subscribe((state) => {
    publish(compose(state))
  })
  return {
    forgetLocalResult(id: string) {
      const state = snapshot.display?.state
      if (state?.status === 'succeeded' && state.localHistory?.kind === 'retained' && state.localHistory.id === id) {
        publish({ state: snapshot.state, display: { state: { status: 'idle' } } })
      }
    },
    // 只标记当前这轮成功结果；起测新一轮或离页后不再沿用旧提示。
    markReportingDisabled() {
      const state = snapshot.state
      if (state.status === 'succeeded') {
        disabledRound = state.roundId
        publish({ ...snapshot, reporting: 'disabled' })
      }
    },
    /** 保存回执刚绑定到本机记录时重算一次反馈：结果页据此出现公开入口。 */
    refreshResultFeedback() {
      publish(compose(session.getState()))
    },
    getSnapshot: () => snapshot,
    subscribe(listener: (current: HomeSnapshot) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start: () => session.startRound()?.result ?? Promise.resolve(undefined),
    cancel: session.cancel,
    onPageShow: session.onPageShow,
    onPageUnload: session.onPageUnload,
    onAppHide: session.onAppHide,
  }
}
