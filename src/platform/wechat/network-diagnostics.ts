import type { LocalIpFailure } from '../../features/network-info/index.ts'

// 局域网地址在真机上可能整条失败，页面只会显示「暂不可用」。「宿主没有该接口」「调用失败」
// 「返回空串」三种原因只存在于宿主回执里，页面和日志之外看不到，因此保留这条唯一线索。
// 构建时设置 VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1 才输出，默认关闭：正式包不在
// 用户设备上留调试输出。宿主测试以纯 Node 加载本模块时没有 `import.meta.env`，先探测再读。
export const networkDiagnosticsEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS === '1'

/**
 * 输出局域网地址读取失败的原始回执。`errMsg` 逐字保留，不加工、不截断：
 * 平台给出的失败文案本身就是排查依据（例如隐私声明、权限或系统限制）。
 * 用 `error` 级别而非 `warn`：真机失败时这是页面之外唯一的线索，不随告警被过滤。
 */
export function reportLocalIpFailure(failure: LocalIpFailure): void {
  if (!networkDiagnosticsEnabled) {
    return
  }
  const detail = failure.status === 'failed' && failure.errMsg ? `: ${failure.errMsg}` : ''
  // eslint-disable-next-line no-console -- 真机失败时页面之外唯一的线索，开关与理由见上方说明。
  console.error(`[network] getLocalIPAddress ${failure.status}${detail}`)
}
