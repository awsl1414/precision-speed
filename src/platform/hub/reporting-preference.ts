import type { HubResult } from './protocol.ts'
import type { HubResultsPort, HubResultsRequest } from './results-port.ts'
import type { HubHttpResponse, HubTask } from './transport.ts'
import { fail, ok, readResponse } from './protocol.ts'

// Hub 新合同：私有上报默认开启，用户在设置里关闭；这里只读写本人开关。
// 开关关闭后保存返回 `{outcome:"disabled"}`，本轮不落库；重新开启不补传关闭期间的轮次。
export interface ReportingPreference {
  readonly enabled: boolean
}

// PUT 的成功响应是原动作回执。`unresolved` 只表示按原键查不到动作，不能推断未写入。
export type ReportingPreferenceChange
  = | { readonly kind: 'applied', readonly preference: ReportingPreference, readonly appliedAtMs: number }
    | { readonly kind: 'unresolved' }

export interface HubReportingPreferencePort {
  readonly read: () => HubTask<HubResult<ReportingPreference>>
  readonly set: (enabled: boolean, actionKey: string) => HubTask<HubResult<ReportingPreferenceChange>>
  /** 写入结果未知时按原动作键查原回执，不新开动作。 */
  readonly receipt: (actionKey: string) => HubTask<HubResult<ReportingPreferenceChange>>
}

const PRODUCT_PREFIX = '/precision-speed'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readPreference(value: unknown): ReportingPreference | undefined {
  // 开关只有唯一字段；多出字段说明响应不是本合同，不能猜默认开启。
  if (!record(value) || Object.keys(value).length !== 1 || typeof value.enabled !== 'boolean') {
    return
  }
  return Object.freeze({ enabled: value.enabled })
}

function readChange(value: unknown, actionKey: string): ReportingPreferenceChange | undefined {
  if (!record(value) || value.action !== 'reporting' || value.key !== actionKey) {
    return
  }
  if (value.outcome === 'unresolved') {
    return Object.freeze({ kind: 'unresolved' as const })
  }
  if (value.outcome !== 'applied' || !isTime(value.appliedAtMs)) {
    return
  }
  const preference = readPreference(value.result)
  return preference
    ? Object.freeze({ kind: 'applied' as const, preference, appliedAtMs: value.appliedAtMs })
    : undefined
}

function delivered<T>(value: HubResult<T>): HubTask<HubResult<T>> {
  return { result: Promise.resolve(value), cancel: () => {} }
}

/**
 * 把开关读写挂到已绑定的本人成绩出口上：只走成员快照与唯一 Bearer，
 * 路径与头仍由 results-port 的精确路由校验。任一响应都必须过严格 DTO。
 */
export function createHubReportingPreferencePort(results: HubResultsPort): HubReportingPreferencePort {
  const path = `${results.appBase}${PRODUCT_PREFIX}/me/results/reporting`

  function send<T>(request: HubResultsRequest, parse: (body: unknown) => T | undefined): HubTask<HubResult<T>> {
    const snapshot = results.current()
    if (snapshot.kind !== 'member') {
      return delivered(fail('signed-out'))
    }
    let task: HubTask<HubHttpResponse>
    try {
      task = results.requestOnce(snapshot, request)
    }
    catch {
      return delivered(fail('unavailable'))
    }
    let cancelled = false
    const result = (async (): Promise<HubResult<T>> => {
      let response: HubHttpResponse
      try {
        response = await task.result
      }
      catch {
        return cancelled ? fail('cancelled') : fail('unavailable')
      }
      if (cancelled) {
        return fail('cancelled')
      }
      const decoded = readResponse(response, 200)
      if (!decoded.ok) {
        return decoded
      }
      const parsed = parse(decoded.value)
      return parsed === undefined ? fail('protocol') : ok(parsed)
    })()
    return {
      result,
      cancel() {
        if (cancelled) {
          return
        }
        cancelled = true
        try {
          task.cancel()
        }
        catch {
          // 取消失败不改变本端已结算的状态。
        }
      },
    }
  }

  return {
    read() {
      return send(
        { method: 'GET', path, headers: { 'Cache-Control': 'no-store' } },
        readPreference,
      )
    },
    set(enabled, actionKey) {
      if (typeof enabled !== 'boolean' || !UUID_V4.test(actionKey)) {
        return delivered(fail('protocol'))
      }
      return send(
        {
          method: 'PUT',
          path,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            'Idempotency-Key': actionKey,
          },
          body: { enabled },
        },
        body => readChange(body, actionKey),
      )
    },
    receipt(actionKey) {
      if (!UUID_V4.test(actionKey)) {
        return delivered(fail('protocol'))
      }
      return send(
        {
          method: 'GET',
          path: `${results.appBase}${PRODUCT_PREFIX}/me/results/receipts/reporting/${actionKey}`,
          headers: { 'Cache-Control': 'no-store' },
        },
        body => readChange(body, actionKey),
      )
    },
  }
}
