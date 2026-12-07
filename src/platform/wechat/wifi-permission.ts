import type { HostFailure } from './host-call.ts'
import type { HostOperation } from './network-diagnostics.ts'
import { callHost, hasObject } from './host-call.ts'

type PermissionHost = Partial<Pick<WechatMiniprogram.Wx, 'getSetting' | 'authorize'>>

/**
 * 读取 Wi-Fi 信息所需的定位权限结论。
 *
 * - `granted`：小程序已拿到 `scope.userLocation`，可以继续读 Wi-Fi。
 * - `denied`：用户明确拒绝过，或者本次请求被拒。此时不再调用 `authorize`（会被立即拒绝），
 *   由页面提示去设置页开启。
 * - `unknown`：宿主没有 `getSetting`/`authorize`，或调用失败。**按未知继续读取**：
 *   查不出权限不等于没有权限，用它拦截读取等于凭空加一道门禁。
 */
export type WifiLocationPermission = 'granted' | 'denied' | 'unknown'

type ReportHostFailure = (operation: HostOperation, failure: HostFailure) => void

/**
 * 只有调用失败才需要诊断。能力缺失（旧基础库没有 `getSetting`/`authorize`）与空回执
 * 都被本模块当作「查不出权限」而继续读取：结果没变，用户和运维也无从处理，
 * 每一次 Wi-Fi 读取都多一条这样的记录只会淹没真正的失败。
 * 调用失败不同：它解释了为什么权限状态是未知的，也常常是「拒绝」的真实来源。
 */
function reportPermissionFailure(report: ReportHostFailure, operation: HostOperation, failure: HostFailure): void {
  if (failure.status === 'failed') {
    report(operation, failure)
  }
}

/**
 * 读取 Wi-Fi 前确认定位权限。
 *
 * Android 与 iOS 都把 Wi-Fi 详情（信号强度、SSID/BSSID）归在位置权限之下：小程序侧没授权时
 * `getConnectedWifi` 只会回一句 `getConnectedWifi:fail`，看不出是权限问题。因此这里先确认，
 * 把「没授权」和「取不到完整 WifiInfo」分开。
 *
 * 只有 `wx.authorize` 能主动申请 `scope.userLocation`；`wx.openSetting` 只能打开设置页，
 * 需要用户点击且只在拒绝后有意义，所以它属于页面提示，不放在读取链路上。
 *
 * 系统定位总开关（Android 的 GPS）不在小程序能改的范围内，`errCode: 12006` 只能靠页面提示
 * 用户去系统设置打开，本模块不尝试绕开它。
 */
export async function ensureWifiLocationPermission(
  getHost: () => PermissionHost,
  reportFailure: ReportHostFailure = () => {},
): Promise<WifiLocationPermission> {
  const host = getHost()
  const setting = await callHost<WechatMiniprogram.GetSettingSuccessCallbackResult>(
    host.getSetting,
    handlers => host.getSetting?.({ success: handlers.success, fail: handlers.fail }),
    value => hasObject(value, 'authSetting'),
  )
  if (setting.status !== 'ok') {
    // 查不到当前授权就照常读取：权限查询失败不是拒绝读取的理由。
    reportPermissionFailure(reportFailure, 'getSetting', setting)
    return 'unknown'
  }
  const granted = setting.value.authSetting['scope.userLocation']
  if (granted === true) {
    return 'granted'
  }
  if (granted === false) {
    // 已经明确拒绝过：`authorize` 会直接失败且不再弹窗，交给页面提示去设置页。
    return 'denied'
  }
  const authorization = await callHost<boolean>(
    host.authorize,
    handlers => host.authorize?.({
      scope: 'scope.userLocation',
      success: () => handlers.success(true),
      fail: handlers.fail,
    }),
  )
  if (authorization.status === 'ok') {
    return 'granted'
  }
  reportPermissionFailure(reportFailure, 'authorize', authorization)
  return authorization.status === 'failed' ? 'denied' : 'unknown'
}
