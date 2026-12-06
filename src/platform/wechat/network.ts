import type { LocalIpFailure, LocalIpReading, SignalStrength } from '../../features/network-info/index.ts'
import type { ConnectionType, SpeedTestDependencies } from '../../features/speed-test/index.ts'
import { createNetworkInformation } from '../../features/network-info/index.ts'
import { reportLocalIpFailure } from './network-diagnostics.ts'

type NetworkApi
  = | 'getNetworkType'
    | 'onNetworkStatusChange'
    | 'offNetworkStatusChange'
    | 'startWifi'
    | 'getConnectedWifi'
    | 'getDeviceInfo'
    | 'getLocalIPAddress'
    | 'setClipboardData'
type NetworkHost = Partial<Pick<WechatMiniprogram.Wx, NetworkApi>>
type ConnectionListener = Parameters<SpeedTestDependencies['subscribeConnection']>[0]
type VerifyCellularSignal = (platform: string, value: number) => boolean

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

function request<T>(start: (success: (result: T) => void, fail: () => void) => void): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    start(resolve, () => resolve(null))
  }).catch(() => null)
}

/**
 * 蜂窝信号的可信区间：`wx.getNetworkType` 的 `signalStrength` 以 dBm 表示，真机上恒为负数。
 * 只有 Android/iOS 真机可能给出蜂窝实测值；缺字段、0、正值以及 -140 以外的离群值都按未读到处理，
 * 避免把占位值当实测强度展示。Wi-Fi 强度走 `getConnectedWifi` 的另一套量程，不经这里。
 */
export function plausibleCellularSignal(platform: string, value: number): boolean {
  return (platform === 'android' || platform === 'ios') && value < 0 && value >= -140
}

function readNetworkSample(host: NetworkHost) {
  return request<WechatMiniprogram.GetNetworkTypeSuccessCallbackResult>((success, fail) => {
    if (host.getNetworkType) {
      host.getNetworkType({ success, fail })
    }
    else {
      fail()
    }
  })
}

function wifiIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value)) {
    return undefined
  }
  const identity = value.toLowerCase()
  return identity === '00:00:00:00:00:00' || identity === '02:00:00:00:00:00' ? undefined : identity
}

export function createWechatNetwork(
  getHost: () => NetworkHost,
  verifyCellularSignal: VerifyCellularSignal = plausibleCellularSignal,
  onLocalIpFailure: (failure: LocalIpFailure) => void = () => {},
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
    const sample = await readNetworkSample(getHost())
    return observedRevision === connectionRevision ? normalizeConnection(sample?.networkType) : lastObservedType
  }

  function subscribeConnection(listener: ConnectionListener): () => void {
    const notify: ConnectionListener = type => listener(type)
    listeners.add(notify)
    if (listeners.size === 1) {
      try {
        stopObserving = observeConnection(getHost())
      }
      catch {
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

  async function readWifiSignal(): Promise<SignalStrength | null> {
    const host = getHost()
    if (!host.startWifi || !host.getConnectedWifi) {
      return null
    }
    const observedRevision = connectionRevision
    const latestRead = ++wifiRead
    const started = await request<boolean>((success, fail) => host.startWifi?.({ success: () => success(true), fail }))
    if (!started || observedRevision !== connectionRevision || latestRead !== wifiRead) {
      return null
    }
    const sample = await request<WechatMiniprogram.GetConnectedWifiSuccessCallbackResult>(
      (success, fail) => host.getConnectedWifi?.({ partialInfo: false, success, fail }),
    )
    if (observedRevision !== connectionRevision || latestRead !== wifiRead) {
      return null
    }
    const identity = wifiIdentity(sample?.wifi?.BSSID)
    if (identity && listeners.size) {
      const changed = lastWifiIdentity !== undefined && lastWifiIdentity !== identity
      lastWifiIdentity = identity
      if (changed) {
        publishChange('wifi')
        return null
      }
    }
    const platform = host.getDeviceInfo?.().platform
    const strength = sample?.wifi?.signalStrength
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0) {
      return null
    }
    if (platform === 'ios') {
      return strength > 0 && strength <= 1 ? { value: strength * 100, unit: '%' } : null
    }
    return platform === 'android' && strength <= 100 ? { value: strength, unit: '%' } : null
  }

  async function readSignal(type: ConnectionType): Promise<SignalStrength | null> {
    if (type === 'wifi') {
      return readWifiSignal()
    }
    if (type === 'unknown' || type === 'offline') {
      return null
    }
    const host = getHost()
    const sample = await readNetworkSample(host)
    const platform = host.getDeviceInfo?.().platform
    const strength = sample?.signalStrength
    if (sample?.networkType !== type || !platform || typeof strength !== 'number' || !Number.isFinite(strength) || strength >= 0) {
      return null
    }
    return verifyCellularSignal(platform, strength) ? { value: strength, unit: 'dBm' } : null
  }

  async function readLocalIpSample(): Promise<LocalIpReading> {
    const host = getHost()
    const call = host.getLocalIPAddress
    if (!call) {
      return { status: 'unsupported' }
    }
    let errMsg = ''
    const sample = await request<WechatMiniprogram.GetLocalIPAddressSuccessCallbackResult>((success, fail) => {
      call.call(host, {
        success,
        fail: (result: WechatMiniprogram.GeneralCallbackResult) => {
          errMsg = typeof result?.errMsg === 'string' ? result.errMsg : ''
          fail()
        },
      })
    })
    if (!sample) {
      return { status: 'failed', errMsg }
    }
    const address = typeof sample.localip === 'string' ? sample.localip.trim() : ''
    return address ? { status: 'available', address } : { status: 'empty' }
  }

  // 局域网地址只在本机读取，不经任何网络请求。回执把「宿主没有该接口」「调用失败」
  // 「返回空串」分开报告：三种原因在页面上都按「暂不可用」呈现，此前一律塌成 null，
  // 真机失败时无法从回执区分是哪一种。地址是否可用仍由 features/network-info 的
  // `readIpAddress` 判定，这里只如实转达宿主结果。
  async function readLocalIp(): Promise<LocalIpReading> {
    let reading = await readLocalIpSample()
    if (reading.status === 'failed' || reading.status === 'empty') {
      // 真机上 `getLocalIPAddress` 可能偶发 fail 或空串（模块未就绪、系统限制、时序）。
      // 单次失败直接判能力缺失会让偶发失败看起来像真的不可用，因此同一接口最多重试一次；
      // 重试仍只转达宿主回执，不构造或推测地址。
      reading = await readLocalIpSample()
    }
    if (reading.status !== 'available') {
      onLocalIpFailure(reading)
    }
    return reading
  }

  async function copyText(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const host = getHost()
      if (host.setClipboardData) {
        host.setClipboardData({ data: text, success: () => resolve(), fail: reject })
      }
      else {
        reject(new Error('剪贴板暂不可用'))
      }
    })
  }

  return { readConnection, subscribeConnection, readWifiSignal, readSignal, readLocalIp, copyText }
}

export function createWechatSpeedTestConnection(getHost: () => Pick<NetworkHost, 'getNetworkType' | 'onNetworkStatusChange' | 'offNetworkStatusChange'>) {
  let revision = 0
  let latest: ConnectionType = 'unknown'
  return {
    async readConnection(): Promise<ConnectionType> {
      const initialRevision = revision
      const sample = await readNetworkSample(getHost())
      return revision === initialRevision ? normalizeConnection(sample?.networkType) : latest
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

const wechatNetwork = createWechatNetwork(() => wx, plausibleCellularSignal, reportLocalIpFailure)

export const { readConnection, subscribeConnection, readWifiSignal, readLocalIp } = wechatNetwork

export const networkInformation = createNetworkInformation(wechatNetwork)
