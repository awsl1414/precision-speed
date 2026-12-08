/**
 * 宿主回调式 API 的回执。
 *
 * 四态必须分开，不能在包装层塌成一个空值：平台没有该接口、调用了但失败、
 * 调用成功却没有值，对应完全不同的排查方向（能力缺失 / 权限或系统限制 / 宿主数据为空）。
 * `failed` 逐字保留宿主给出的 `errMsg`，不加工、不截断，平台文案本身就是排查依据。
 *
 * `errCode` 是可选字段：同一句 `errMsg`（例如 `getConnectedWifi:fail`）常被多种原因共用，
 * 区分它们的是错误码（12000 未 init / 12005 Wi-Fi 未开 / 12006 GPS 未开 / 12010 系统内部错误）。
 * 并非所有 API 的 `fail` 回执都带错误码，缺失即省略，不填 0、不填 `NaN`。
 */
export type HostReply<T>
  = | { readonly status: 'ok', readonly value: T }
    | { readonly status: 'unsupported' }
    | { readonly status: 'empty' }
    | { readonly status: 'failed', readonly errMsg: string, readonly errCode?: number }

/** 非成功回执。`empty` 也保留：调用成功但没给值同样需要排查。 */
export type HostFailure = Exclude<HostReply<unknown>, { readonly status: 'ok' }>

export interface HostHandlers<T> {
  readonly success: (value: T) => void
  readonly fail: (result?: WechatMiniprogram.GeneralCallbackResult) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 回执里某字段是否为非空字符串，用于把「调用成功但没给值」判为 `empty`。 */
export function hasNonEmptyString(value: unknown, field: string): boolean {
  return isRecord(value) && typeof value[field] === 'string' && value[field] !== ''
}

/** 回执里某字段是否为对象，用于把「调用成功但没有这段结构」判为 `empty`。 */
export function hasObject(value: unknown, field: string): boolean {
  return isRecord(value) && typeof value[field] === 'object' && value[field] !== null
}

/**
 * `fail` 回执里的错误码。
 *
 * 声明形状并不统一：Wi-Fi 类接口（`startWifi`、`getConnectedWifi`）的 `fail` 参数是
 * `WifiError`，`errCode` 必填且注释里就是官方码表（12000 not init / 12005 wifi not turned on /
 * 12006 gps not turned on / 12010 system internal error 等）；`getLocalIPAddress` 等只声明
 * `GeneralCallbackResult`（只有 `errMsg`），宿主仍可能附加 `errCode`。本函数统一按未知值读取，
 * 只保留有限数字：`NaN`、`Infinity`、字符串 `'12010'`、缺失一律省略，否则诊断输出里会出现
 * `errCode=NaN` 这类看不出责任的记录。
 */
function failureErrCode(result: WechatMiniprogram.GeneralCallbackResult | undefined): number | undefined {
  const code = isRecord(result) ? result.errCode : undefined
  return typeof code === 'number' && Number.isFinite(code) ? code : undefined
}

/**
 * 调用一个回调式宿主 API 并归类回执。
 *
 * - `api` 传宿主成员本身（不是布尔）：平台没有该接口时回 `unsupported`，与「调用了但失败」区分。
 * - `present` 判定回执是否真的带值，缺省视为带值；判为假时回 `empty`。
 * - 回调 `fail` 与同步抛错都归 `failed`，`errMsg` 逐字保留；先到的那次回执为准，迟到的忽略。
 * - `fail` 带有限数字 `errCode` 时一并保留，见 `failureErrCode`。
 */
export function callHost<T>(
  api: unknown,
  invoke: (handlers: HostHandlers<T>) => void,
  present: (value: unknown) => boolean = () => true,
): Promise<HostReply<T>> {
  if (!api) {
    return Promise.resolve({ status: 'unsupported' })
  }
  return new Promise<HostReply<T>>((resolve) => {
    let settled = false
    const finish = (reply: HostReply<T>) => {
      if (settled) {
        return
      }
      settled = true
      resolve(reply)
    }
    try {
      invoke({
        success: value => finish(present(value) ? { status: 'ok', value } : { status: 'empty' }),
        fail: (result) => {
          const errMsg = typeof result?.errMsg === 'string' ? result.errMsg : ''
          const errCode = failureErrCode(result)
          finish(errCode === undefined
            ? { status: 'failed', errMsg }
            : { status: 'failed', errMsg, errCode })
        },
      })
    }
    catch (error) {
      // 宿主把「接口在但调用异常」走同步抛错；与回调 fail 同样归类，不吞掉原因。
      finish({ status: 'failed', errMsg: error instanceof Error ? error.message : String(error) })
    }
  })
}
