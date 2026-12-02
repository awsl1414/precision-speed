import type { HubFailure } from '../../platform/hub/protocol.ts'
import type { HubReportingPreferencePort } from '../../platform/hub/reporting-preference.ts'

// 上报开关是用户级隐私设置：默认开启，关闭后 Hub 不再保存新轮次，既有成绩仍可读删。
// 页面只经这个消费层读写；失败不自动重开、不把未知当成已保存。
export type ReportingPreferenceFailure
  = | 'unavailable'
    | 'signed-out'
    | 'cancelled'
    | 'protocol'
    | 'hub-error'

export type ReportingPreferenceRead
  = | { readonly kind: 'ready', readonly enabled: boolean }
    | { readonly kind: 'failed', readonly reason: ReportingPreferenceFailure }

export type ReportingPreferenceWrite
  = | { readonly kind: 'applied', readonly enabled: boolean }
    | { readonly kind: 'unresolved', readonly actionKey: string }
    | { readonly kind: 'failed', readonly reason: ReportingPreferenceFailure }

export interface ReportingPreferenceClient {
  readonly available: boolean
  readonly read: () => Promise<ReportingPreferenceRead>
  /** 写入并记住本次动作键；结果未知时用 `check` 按原键查证，不另开动作。 */
  readonly set: (enabled: boolean) => Promise<ReportingPreferenceWrite>
  readonly check: () => Promise<ReportingPreferenceWrite>
  readonly pending: () => { readonly enabled: boolean, readonly actionKey: string } | undefined
  readonly clearPending: () => void
}

// Hub 内核以 kind 或 hub-error 报告失败；这里收敛成页面能直接提示的原因。
// 5xx 属依赖不可用，与网络失败同样可稍后重试；其余业务错误码按 hub-error 呈现。
function reasonOf(failure: HubFailure): ReportingPreferenceFailure {
  if (failure.kind === 'signed-out' || failure.kind === 'cancelled' || failure.kind === 'protocol') {
    return failure.kind
  }
  if (failure.kind === 'hub-error') {
    if (failure.status === 401) {
      return 'signed-out'
    }
    return failure.status >= 500 ? 'unavailable' : 'hub-error'
  }
  return 'unavailable'
}

export function createReportingPreferenceClient(deps: {
  readonly port: HubReportingPreferencePort | undefined
  readonly createActionKey: () => string | undefined
}): ReportingPreferenceClient {
  const { port } = deps
  let pending: { readonly enabled: boolean, readonly actionKey: string } | undefined

  function accept(actionKey: string, result: Awaited<ReturnType<HubReportingPreferencePort['set']>['result']>): ReportingPreferenceWrite {
    if (!result.ok) {
      // 失败时保留已记下的动作键；页面可提示「结果待核对」，不自动重开。
      return { kind: 'failed', reason: reasonOf(result.error) }
    }
    pending = undefined
    return result.value.kind === 'applied'
      ? { kind: 'applied', enabled: result.value.preference.enabled }
      : { kind: 'unresolved', actionKey }
  }

  return {
    available: Boolean(port),
    async read() {
      if (!port) {
        return { kind: 'failed', reason: 'unavailable' }
      }
      const result = await port.read().result
      return result.ok
        ? { kind: 'ready', enabled: result.value.enabled }
        : { kind: 'failed', reason: reasonOf(result.error) }
    },
    async set(enabled) {
      if (!port) {
        return { kind: 'failed', reason: 'unavailable' }
      }
      const actionKey = deps.createActionKey()
      if (!actionKey) {
        return { kind: 'failed', reason: 'unavailable' }
      }
      pending = { enabled, actionKey }
      return accept(actionKey, await port.set(enabled, actionKey).result)
    },
    async check() {
      if (!port || !pending) {
        return { kind: 'failed', reason: 'unavailable' }
      }
      return accept(pending.actionKey, await port.receipt(pending.actionKey).result)
    },
    pending: () => pending && { ...pending },
    clearPending() {
      pending = undefined
    },
  }
}
