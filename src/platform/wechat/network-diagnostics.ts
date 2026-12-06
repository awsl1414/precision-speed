import type { HostFailure } from './host-call.ts'

/** 需要排查的宿主能力。新增调用点时在此登记，输出按能力名区分责任来源。 */
export type HostOperation = 'getNetworkType' | 'startWifi' | 'getConnectedWifi' | 'getLocalIPAddress' | 'setClipboardData'

// 宿主回执的失败原因只存在于 `fail` 回调里，页面只会显示「暂不可用」或「读取失败」。
// 构建时设置 VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1 才输出，默认关闭：正式包不在
// 用户设备上留调试输出。宿主测试以纯 Node 加载本模块时没有 `import.meta.env`，先探测再读。
export const networkDiagnosticsEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS === '1'

/**
 * 输出一条非成功的宿主回执。`errMsg` 逐字保留，不加工、不截断：平台给出的失败文案
 * 本身就是排查依据（例如隐私声明、权限或系统限制）。
 * 回执带 `errCode` 时插在状态之后（`failed errCode=12010: getConnectedWifi:fail ...`）：
 * 多个原因共用同一句 `errMsg` 时，错误码是唯一能分出责任层的字段。
 * 用 `error` 级别而非 `warn`：真机失败时这是页面之外唯一的线索，不随告警被过滤。
 */
export function reportHostFailure(operation: HostOperation, failure: HostFailure): void {
  if (!networkDiagnosticsEnabled) {
    return
  }
  const failed = failure.status === 'failed'
  const code = failed && failure.errCode !== undefined ? ` errCode=${failure.errCode}` : ''
  const detail = failed && failure.errMsg ? `: ${failure.errMsg}` : ''
  // eslint-disable-next-line no-console -- 真机失败时页面之外唯一的线索，开关与理由见上方说明。
  console.error(`[network] ${operation} ${failure.status}${code}${detail}`)
}
