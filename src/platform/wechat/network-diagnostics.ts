import type { HostFailure } from './host-call.ts'

/** 需要排查的宿主能力。新增调用点时在此登记，输出按能力名区分责任来源。 */
export type HostOperation = 'getNetworkType' | 'startWifi' | 'getConnectedWifi' | 'getLocalIPAddress' | 'setClipboardData' | 'getSetting' | 'authorize'

// 宿主回执的失败原因只存在于 `fail` 回调里，页面只会显示「暂不可用」「读取失败」或「系统未提供」。
// 默认跟随构建类型：开发构建（`wv dev` / 开发者工具）直接输出，正式构建不输出，
// 用户设备上不留调试输出。显式设置 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 或 `=0`
// 可以覆盖默认值（体验版排障时用 `=1` 构建）。
//
// 判定用 `import.meta.env.DEV` 而不是 `MODE !== 'production'`：前者只对开发构建为真，
// 后者会把任何自定义 mode（staging 等）都算成开发构建，等于让 `[network]` 混进非正式包。
// 两个值都是构建期字面量，正式包里整个 `console.error` 会被静态移除。
// 宿主测试以纯 Node 加载本模块时没有 `import.meta.env`，先探测再读。
// 未设置时跟随构建类型：`import.meta.env.DEV` 只在 `wv dev` 为真（`wv build` 注入 `false`）。
//
// 形状要求：两个分支在正式构建里都必须能算成字面 `false`。weapp-vite 把 `import.meta.env`
// 整体替换成运行时对象（`globalThis.__weappViteImportMetaEnv`），所以 `typeof import.meta.env`
// 那半句**不会**被摇掉；只有两支同值时整句才折成 `false`，`[network]` 才能被整体移除。
// 不要在条件里单独加 `typeof import.meta.env !== 'undefined' &&`：那会让整句变成运行时判断，
// 正式包就会带着诊断字符串（已实测）。
export const networkDiagnosticsEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS === '1'
    || (import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS !== '0' && import.meta.env.DEV === true)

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
