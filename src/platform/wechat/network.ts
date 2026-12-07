import type { LocalIpReading, SignalFailureReason, SignalReading } from '../../features/network-info/index.ts'
import type { ConnectionType, SpeedTestDependencies } from '../../features/speed-test/index.ts'
import type { HostFailure } from './host-call.ts'
import type { HostOperation } from './network-diagnostics.ts'
import type { WifiLocationPermission } from './wifi-permission.ts'
import { createNetworkInformation } from '../../features/network-info/index.ts'
import { callHost, hasNonEmptyString, hasObject } from './host-call.ts'
import { reportHostFailure } from './network-diagnostics.ts'
import { ensureWifiLocationPermission } from './wifi-permission.ts'

type NetworkApi
  = | 'getNetworkType'
    | 'onNetworkStatusChange'
    | 'offNetworkStatusChange'
    | 'startWifi'
    | 'getConnectedWifi'
    | 'getDeviceInfo'
    | 'getLocalIPAddress'
    | 'setClipboardData'
    | 'getSetting'
    | 'authorize'
type NetworkHost = Partial<Pick<WechatMiniprogram.Wx, NetworkApi>>
type ConnectionListener = Parameters<SpeedTestDependencies['subscribeConnection']>[0]
type VerifyCellularSignal = (platform: string, value: number) => boolean
type ReportHostFailure = (operation: HostOperation, failure: HostFailure) => void
type EnsureWifiPermission = (getHost: () => NetworkHost, reportFailure: ReportHostFailure) => Promise<WifiLocationPermission>

function unavailableSignal(reason?: SignalFailureReason): SignalReading {
  return reason ? { status: 'unavailable', reason } : { status: 'unavailable' }
}

/**
 * Wi-Fi 类接口的错误码 → 可执行的下一步。
 * 12005（Wi-Fi 未开）、12006（GPS 未开）、12010（取不到完整 WifiInfo）在页面上对应三种不同提示：
 * 同一句 `getConnectedWifi:fail` 不能把三者都说成「暂不可用」。其它码（12000 未 init 等）
 * 没有用户可执行的下一步，不给分类，避免编造一条做不到的建议。
 */
function wifiFailureReason(failure: HostFailure): SignalFailureReason | undefined {
  if (failure.status !== 'failed') {
    return
  }
  switch (failure.errCode) {
    case 12005:
      return 'wifi-off'
    case 12006:
      return 'location-off'
    case 12010:
      return 'incomplete'
  }
}

/**
 * 真机平台上的 Wi-Fi 强度判读：Android 0–100 原样为百分比，iOS (0, 1] 乘 100。
 *
 * 读不到可解释的值（缺失、非有限、为负、超出该平台量程）统一给 `incomplete`，不落到无原因的
 * 「暂不可用」：真机上调用已经成功却拿不到强度，就是「Wi-Fi 已连接，系统不提供强度」，
 * 与 `errCode: 12010`（取不到完整 WifiInfo）对用户是同一件事。
 * 非真机平台（开发者工具等）不经过这里：那里没有实测强度，也没有用户能执行的动作。
 */
function wifiStrengthReading(platform: 'android' | 'ios', strength: unknown): SignalReading {
  if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0) {
    return unavailableSignal('incomplete')
  }
  if (platform === 'ios') {
    return strength > 0 && strength <= 1
      ? { status: 'available', strength: { value: strength * 100, unit: '%' } }
      : unavailableSignal('incomplete')
  }
  return strength <= 100
    ? { status: 'available', strength: { value: strength, unit: '%' } }
    : unavailableSignal('incomplete')
}

function normalizeConnection(type: unknown): ConnectionType {
  switch (type) {
    case 'wifi':
    case '2g':
    case '3g':
    case '4g':
    case '5g':
      return type
    case 'none':
      return 'offline'
    default:
      return 'unknown'
  }
}

/**
 * 蜂窝信号的可信区间：`wx.getNetworkType` 的 `signalStrength` 以 dBm 表示，真机上恒为负数。
 * 只有 Android/iOS 真机可能给出蜂窝实测值；缺字段、0、正值以及 -140 以外的离群值都按未读到处理，
 * 避免把占位值当实测强度展示。Wi-Fi 强度走 `getConnectedWifi` 的另一套量程，不经这里。
 */
export function plausibleCellularSignal(platform: string, value: number): boolean {
  return (platform === 'android' || platform === 'ios') && value < 0 && value >= -140
}

// 制式读取是「连接类型」和「蜂窝强度」共用的入口：能力缺失、调用失败、返回空值都不能塌成
// 同一个空值，否则真机读不到制式时无法判断是宿主没有该接口还是本次调用失败。
function readNetworkSample(host: NetworkHost) {
  return callHost<WechatMiniprogram.GetNetworkTypeSuccessCallbackResult>(
    host.getNetworkType,
    handlers => host.getNetworkType?.({ success: handlers.success, fail: handlers.fail }),
    value => hasNonEmptyString(value, 'networkType'),
  )
}

function wifiIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value)) {
    return undefined
  }
  const identity = value.toLowerCase()
  return identity === '00:00:00:00:00:00' || identity === '02:00:00:00:00:00' ? undefined : identity
}

/**
 * 局域网回执的适配层形态。页面的 `LocalIpReading` 在 `failed` 分支只带 `errMsg`
 * （页面只用到「读取失败」这个结论），而诊断要区分同一句 `errMsg` 背后的原因还需要 `errCode`，
 * 因此在适配层内部多保留一个字段；`HostReply` 的 `failed` 分支变化时同步这里。
 */
type LocalIpSample
  = | { readonly status: 'available', readonly address: string }
    | { readonly status: 'unsupported' }
    | { readonly status: 'empty' }
    | { readonly status: 'failed', readonly errMsg: string, readonly errCode?: number }

/** 适配层回执 → 页面形态：`failed` 只转达 `errMsg`，错误码只进诊断输出。 */
function localIpReading(sample: LocalIpSample): LocalIpReading {
  switch (sample.status) {
    case 'available':
      return { status: 'available', address: sample.address }
    case 'failed':
      return { status: 'failed', errMsg: sample.errMsg }
    case 'empty':
      return { status: 'empty' }
    case 'unsupported':
      return { status: 'unsupported' }
  }
}

export function createWechatNetwork(
  getHost: () => NetworkHost,
  verifyCellularSignal: VerifyCellularSignal = plausibleCellularSignal,
  reportFailure: ReportHostFailure = () => {},
  ensureWifiPermission: EnsureWifiPermission = (host, report) => ensureWifiLocationPermission(host, report),
) {
  const listeners = new Set<ConnectionListener>()
  let stopObserving: (() => void) | undefined
  let lastObservedType: ConnectionType = 'unknown'
  let lastWifiIdentity: string | undefined
  let connectionRevision = 0
  let wifiRead = 0

  function publishChange(type: ConnectionType) {
    lastObservedType = type
    const observedRevision = ++connectionRevision
    for (const listener of [...listeners]) {
      if (connectionRevision !== observedRevision) {
        break
      }
      if (listeners.has(listener)) {
        listener(type)
      }
    }
  }

  function observeConnection(host: NetworkHost) {
    if (!host.onNetworkStatusChange || !host.offNetworkStatusChange) {
      return
    }
    let active = true
    const onChange = (event: WechatMiniprogram.OnNetworkStatusChangeListenerResult | WechatMiniprogram.GeneralCallbackResult) => {
      if (active && 'networkType' in event) {
        lastWifiIdentity = undefined
        publishChange(event.isConnected === false ? 'offline' : normalizeConnection(event.networkType))
      }
    }
    host.onNetworkStatusChange(onChange)
    return () => {
      active = false
      host.offNetworkStatusChange?.(onChange)
    }
  }

  async function readConnection(): Promise<ConnectionType> {
    const observedRevision = connectionRevision
    const reply = await readNetworkSample(getHost())
    // 制式读不到时页面按「未知」呈现，所以这里仍返回 ConnectionType：能力缺失、调用失败、
    // 返回空串的区分留在 `reportFailure` 的回执里，不在包装处再构造第二个结论。
    if (reply.status !== 'ok') {
      reportFailure('getNetworkType', reply)
    }
    return observedRevision === connectionRevision
      ? normalizeConnection(reply.status === 'ok' ? reply.value.networkType : undefined)
      : lastObservedType
  }

  function subscribeConnection(listener: ConnectionListener): () => void {
    const notify: ConnectionListener = type => listener(type)
    listeners.add(notify)
    if (listeners.size === 1) {
      try {
        stopObserving = observeConnection(getHost())
      }
      catch {
        // 事件订阅失败只少一条变化推送，读取连接仍按需轮询，页面不会因此空白；
        // 因此不把它当成需要人工介入的失败，也不在这里补诊断。
        stopObserving = undefined
      }
    }
    return () => {
      if (listeners.delete(notify) && !listeners.size) {
        lastWifiIdentity = undefined
        ++wifiRead
        stopObserving?.()
        stopObserving = undefined
      }
    }
  }

  async function readWifiSignal(): Promise<SignalReading> {
    const host = getHost()
    // 两个能力必须同时存在才能完成一次 Wi-Fi 读取：分开上报，避免把「没有 startWifi」
    // 说成「没有 getConnectedWifi」。
    if (!host.startWifi) {
      reportFailure('startWifi', { status: 'unsupported' })
      return unavailableSignal()
    }
    if (!host.getConnectedWifi) {
      reportFailure('getConnectedWifi', { status: 'unsupported' })
      return unavailableSignal()
    }
    // 位置权限先于 `startWifi`：Android 与 iOS 都把 Wi-Fi 详情归在位置权限之下，
    // 没授权时 `getConnectedWifi` 只回一句 `getConnectedWifi:fail`，看不出是权限问题。
    // 已明确拒绝时不发起读取，直接给出可执行的结论；查不出权限时照常读取（见 wifi-permission）。
    const permission = await ensureWifiPermission(() => getHost(), reportFailure)
    if (permission === 'denied') {
      return unavailableSignal('permission-denied')
    }
    const observedRevision = connectionRevision
    const latestRead = ++wifiRead
    // 依赖链：`getConnectedWifi` 在未先调用 `startWifi` 时直接回 `errCode: 12000 (not init)`，
    // 这个失败与「Wi-Fi 没开」(12005) 看起来一样（都只有一句 `getConnectedWifi:fail`）。
    // 因此 `startWifi` 不是可选预热步骤：它失败就必须整条判失败，不能继续调用，
    // 也不得把它删成「只在需要时预热」。平台另有一条 `startWifi` 专属失败链，
    // 这里如实上报为 `startWifi` 而不得改记到 `getConnectedWifi`。
    const started = await callHost<boolean>(
      host.startWifi,
      handlers => host.startWifi?.({ success: () => handlers.success(true), fail: handlers.fail }),
    )
    if (started.status !== 'ok') {
      reportFailure('startWifi', started)
      return unavailableSignal(wifiFailureReason(started))
    }
    if (observedRevision !== connectionRevision || latestRead !== wifiRead) {
      return unavailableSignal()
    }
    // `partialInfo` 固定为 `false`：只有完整 WifiInfo 带 `signalStrength`。官方 WifiInfo 注释写明
    // `partialInfo: true` 时 Android 只返回 SSID、iOS 只返回 SSID 与 BSSID，因此部分信息永远读不到强度。
    // 文档建议用部分信息规避 `12010`，但本字段要的就是强度，换过去等于把「失败」变成「永远没有强度」，
    // 所以宁可保留完整请求并如实分类，也不要改成部分信息或加一轮重试。
    const reply = await callHost<WechatMiniprogram.GetConnectedWifiSuccessCallbackResult>(
      host.getConnectedWifi,
      handlers => host.getConnectedWifi?.({ partialInfo: false, success: handlers.success, fail: handlers.fail }),
      value => hasObject(value, 'wifi'),
    )
    if (reply.status !== 'ok') {
      reportFailure('getConnectedWifi', reply)
      return unavailableSignal(wifiFailureReason(reply))
    }
    if (observedRevision !== connectionRevision || latestRead !== wifiRead) {
      return unavailableSignal()
    }
    const wifi = reply.value.wifi
    const identity = wifiIdentity(wifi?.BSSID)
    if (identity && listeners.size) {
      const changed = lastWifiIdentity !== undefined && lastWifiIdentity !== identity
      lastWifiIdentity = identity
      if (changed) {
        publishChange('wifi')
        return unavailableSignal()
      }
    }
    const platform = host.getDeviceInfo?.().platform
    // 平台不是真机（开发者工具等）就没有实测强度可言，保持无原因的「暂不可用」：
    // 那里没有用户能执行的动作，给分类会把环境限制说成设备问题。
    if (platform !== 'android' && platform !== 'ios') {
      return unavailableSignal()
    }
    return wifiStrengthReading(platform, wifi?.signalStrength)
  }

  async function readSignal(type: ConnectionType): Promise<SignalReading> {
    if (type === 'wifi') {
      return readWifiSignal()
    }
    if (type === 'unknown' || type === 'offline') {
      return unavailableSignal()
    }
    const host = getHost()
    const reply = await readNetworkSample(host)
    if (reply.status !== 'ok') {
      reportFailure('getNetworkType', reply)
      return unavailableSignal()
    }
    const platform = host.getDeviceInfo?.().platform
    const strength = reply.value.signalStrength
    if (reply.value.networkType !== type || !platform || typeof strength !== 'number' || !Number.isFinite(strength) || strength >= 0) {
      return unavailableSignal()
    }
    return verifyCellularSignal(platform, strength)
      ? { status: 'available', strength: { value: strength, unit: 'dBm' } }
      : unavailableSignal()
  }

  async function readLocalIpSample(): Promise<LocalIpSample> {
    const host = getHost()
    const reply = await callHost<WechatMiniprogram.GetLocalIPAddressSuccessCallbackResult>(
      host.getLocalIPAddress,
      handlers => host.getLocalIPAddress?.({ success: handlers.success, fail: handlers.fail }),
    )
    if (reply.status === 'failed') {
      // 错误码逐字保留给诊断：同一句 `getLocalIPAddress:fail` 可能对应未授权、系统限制或时序，
      // 区分它们的是 `errCode`。回执没有有限数字错误码时省略该字段，不填占位值。
      return reply.errCode === undefined
        ? { status: 'failed', errMsg: reply.errMsg }
        : { status: 'failed', errMsg: reply.errMsg, errCode: reply.errCode }
    }
    if (reply.status !== 'ok') {
      return reply.status === 'unsupported' ? { status: 'unsupported' } : { status: 'empty' }
    }
    // 成功回执也可能没给地址：`localip` 为空串或非字符串都判 `empty`，不构造、不推测地址。
    const address = typeof reply.value.localip === 'string' ? reply.value.localip.trim() : ''
    return address ? { status: 'available', address } : { status: 'empty' }
  }

  // 局域网地址只在本机读取，不经任何网络请求。回执把「宿主没有该接口」「调用失败」
  // 「返回空值」分开报告：三者在页面上各给不同结论（设备不支持 / 读取失败 / 暂不可用），
  // 此前一律塌成 null，真机失败时无法从回执区分是哪一种。地址是否可用仍由
  // features/network-info 的 `readIpAddress` 判定，这里只如实转达宿主结果。
  async function readLocalIp(): Promise<LocalIpReading> {
    // 每次读取只调用一次宿主接口，不做自动重试：
    // 1) 本能力规格要求失败后保持结论、不产生自动重试，重试由页面「刷新」或切网触发；
    // 2) 只上报第二次回执会丢掉最接近真实原因的首轮 `errCode`（例如首轮 12006 后转 12010），
    //    真机排障看到的将是被替换过的结论。
    const sample = await readLocalIpSample()
    if (sample.status !== 'available') {
      reportFailure('getLocalIPAddress', sample)
    }
    return localIpReading(sample)
  }

  // 剪贴板失败不需要人工介入，但页面只能区分「复制失败」。原因（没有接口 / 宿主拒绝 / 同步抛错）
  // 只存在于回执里，因此同样按四态上报一条诊断；对外仍只 reject 一个错误。
  async function copyText(text: string): Promise<void> {
    const host = getHost()
    const reply = await callHost<boolean>(
      host.setClipboardData,
      handlers => host.setClipboardData?.({ data: text, success: () => handlers.success(true), fail: handlers.fail }),
    )
    if (reply.status === 'ok') {
      return
    }
    reportFailure('setClipboardData', reply)
    throw new Error(reply.status === 'failed' && reply.errMsg ? reply.errMsg : '剪贴板暂不可用')
  }

  return { readConnection, subscribeConnection, readWifiSignal, readSignal, readLocalIp, copyText }
}

export function createWechatSpeedTestConnection(getHost: () => Pick<NetworkHost, 'getNetworkType' | 'onNetworkStatusChange' | 'offNetworkStatusChange'>) {
  let revision = 0
  let latest: ConnectionType = 'unknown'
  return {
    async readConnection(): Promise<ConnectionType> {
      const initialRevision = revision
      const reply = await readNetworkSample(getHost())
      // 测速专用订阅只读制式：能力缺失或调用失败一律按 unknown 处理。诊断不在这里重复输出，
      // 同一失败在主适配层的 `readConnection` 已经上报一次（见 `network-diagnostics.ts`）。
      return revision === initialRevision
        ? normalizeConnection(reply.status === 'ok' ? reply.value.networkType : undefined)
        : latest
    },
    subscribeConnection(listener: ConnectionListener): () => void {
      const host = getHost()
      if (!host.onNetworkStatusChange || !host.offNetworkStatusChange) {
        return () => {}
      }
      let active = true
      const onChange = (event: WechatMiniprogram.OnNetworkStatusChangeListenerResult | WechatMiniprogram.GeneralCallbackResult) => {
        if (active && event && 'isConnected' in event && typeof event.isConnected === 'boolean') {
          latest = event.isConnected ? normalizeConnection(event.networkType) : 'offline'
          revision++
          listener(latest)
        }
      }
      host.onNetworkStatusChange(onChange)
      return () => {
        if (active) {
          active = false
          host.offNetworkStatusChange?.(onChange)
        }
      }
    },
  }
}

export const wechatSpeedTestConnection = createWechatSpeedTestConnection(() => wx)

const wechatNetwork = createWechatNetwork(() => wx, plausibleCellularSignal, reportHostFailure)

export const { readConnection, subscribeConnection, readWifiSignal, readLocalIp } = wechatNetwork

export const networkInformation = createNetworkInformation(wechatNetwork)
