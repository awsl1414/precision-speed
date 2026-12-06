import type { ConnectionType, SpeedTestDependencies, SpeedTestRequest } from '../speed-test/index.ts'
import { readIpAddress } from './ip-address.ts'
import { publicIp } from './public-ip.ts'

export type NetworkField<T>
  = | { readonly status: 'loading' }
    | { readonly status: 'available', readonly value: T }
    | { readonly status: 'unavailable' }

export interface SignalStrength {
  readonly value: number
  readonly unit: '%' | 'dBm'
}

/**
 * 局域网地址的宿主回执。把「宿主没有该接口」「调用失败」「返回空串」分开报告：
 * 三种原因在页面上都按「暂不可用」呈现，但排障时必须能分辨，否则真机失败无从定位。
 * 地址是否可用（含占位值与非法形态）仍由 `readIpAddress` 判定，不在此处放行。
 */
export type LocalIpReading
  = | { readonly status: 'available', readonly address: string }
    | { readonly status: 'unsupported' }
    | { readonly status: 'empty' }
    | { readonly status: 'failed', readonly errMsg: string }

/** 局域网地址读不到时的宿主回执原因；页面一律按「暂不可用」呈现。 */
export type LocalIpFailure = Exclude<LocalIpReading, { status: 'available' }>

export interface NetworkSummary {
  readonly connection: NetworkField<ConnectionType>
  readonly signal: NetworkField<SignalStrength>
  readonly publicIp: NetworkField<string>
}

export interface NetworkDetails {
  readonly revision: number
  readonly summary: NetworkSummary
  readonly publicIp: PublicIpField
  readonly localIp: NetworkField<string>
}

// 公网出口地址默认展示（D-07）：条件满足时进入 pending 并立即自动发起查询，
// 没有「等用户点按」的停留态。pending 只在一个同步回合内存在，页面按「获取中」呈现。
export type PublicIpField
  = | { readonly status: 'disabled' }
    | NetworkField<string>
    | { readonly status: 'checking' | 'pending' | 'offline' | 'paused' }

export type IpField = 'publicIp' | 'localIp'
export type CopyIpResult = 'copied' | 'failed' | 'unavailable' | 'stale'

export interface PublicIpSource {
  readonly read: () => SpeedTestRequest<string | null>
}

interface NetworkInformationDependencies extends Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'> {
  readonly readSignal: (connection: ConnectionType) => Promise<SignalStrength | null>
  readonly readLocalIp: () => Promise<LocalIpReading>
  readonly copyText: (text: string) => Promise<void>
}

const loading = { status: 'loading' } as const
const unavailable = { status: 'unavailable' } as const

export const initialNetworkDetails: NetworkDetails = {
  revision: 0,
  summary: { connection: loading, signal: loading, publicIp: unavailable },
  publicIp: { status: 'disabled' },
  localIp: loading,
}

function available<T>(value: T): NetworkField<T> {
  return { status: 'available', value }
}

function fieldFrom<T>(value: T | null): NetworkField<T> {
  return value === null ? unavailable : available(value)
}

async function read<T>(reader: () => Promise<T>): Promise<T | null> {
  try {
    return await reader()
  }
  catch {
    return null
  }
}

export function createNetworkInformation(deps: NetworkInformationDependencies) {
  type Listener = (details: NetworkDetails) => void
  const summaryListeners = new Set<Listener>()
  const detailListeners = new Set<Listener>()
  let details = initialNetworkDetails
  let revision = 0
  let stopConnection: (() => void) | undefined
  let publicIpSource: PublicIpSource | undefined
  let publicIpRequest: SpeedTestRequest<string | null> | undefined
  let publicIpRevision = 0
  let speedTestActive = false

  function publish(next: NetworkDetails) {
    const summaryChanged = details.summary !== next.summary
    details = next
    const listeners = summaryChanged ? [...summaryListeners, ...detailListeners] : [...detailListeners]
    for (const listener of listeners) {
      if (details !== next) {
        break
      }
      if (summaryListeners.has(listener) || detailListeners.has(listener)) {
        listener(next)
      }
    }
    // 所有进入 pending 的路径都从 publish 收口，查询在此统一自动发起。
    // 查询自身 publish 的是 loading/结果态，不会再次进入这里。
    beginPublicIpLookup()
  }

  function canApply(fieldRevision: number) {
    const { connection } = details.summary
    return revision === fieldRevision && !(connection.status === 'available' && connection.value === 'offline')
  }

  function resetPublicIp(connection: NetworkField<ConnectionType>): PublicIpField {
    ++publicIpRevision
    const pending = publicIpRequest
    publicIpRequest = undefined
    try {
      pending?.abort()
    }
    catch {
      // 代次已失效，即使宿主释放失败也不接收旧回执。
    }
    if (!publicIpSource) {
      return initialNetworkDetails.publicIp
    }
    const offline = connection.status === 'available' && connection.value === 'offline'
    const status = speedTestActive ? 'paused' : offline ? 'offline' : connection.status === 'loading' ? 'checking' : 'pending'
    return { status }
  }

  function setOffline(fieldRevision: number) {
    const connection = available<ConnectionType>('offline')
    publish({
      revision: fieldRevision,
      summary: { connection, signal: unavailable, publicIp: unavailable },
      publicIp: resetPublicIp(connection),
      localIp: unavailable,
    })
  }

  async function loadSignal(fieldRevision: number, knownConnection?: ConnectionType) {
    const connection = knownConnection ?? await read(deps.readConnection) ?? 'unknown'
    if (revision !== fieldRevision) {
      return
    }
    if (connection === 'offline') {
      setOffline(fieldRevision)
      return
    }
    if (!knownConnection) {
      const field = available(connection)
      publish({
        ...details,
        summary: { ...details.summary, connection: field },
        publicIp: details.publicIp.status === 'checking' ? resetPublicIp(field) : details.publicIp,
      })
    }
    if (!canApply(fieldRevision)) {
      return
    }
    const signal = await read(() => deps.readSignal(connection))
    if (canApply(fieldRevision)) {
      publish({ ...details, summary: { ...details.summary, signal: fieldFrom(signal) } })
    }
  }

  async function loadLocalIp(fieldRevision: number) {
    const reading = await read(deps.readLocalIp)
    // 宿主回执说明了「取到了什么」，地址能否展示仍由本层校验：`0.0.0.0`、全零和
    // 非法形态一律按未读到处理，不把占位值或错误值当成实测地址。
    const address = reading?.status === 'available' ? readIpAddress(reading.address) : null
    if (canApply(fieldRevision) && detailListeners.size) {
      publish({ ...details, localIp: fieldFrom(address) })
    }
  }

  function refresh(knownConnection?: ConnectionType) {
    if (!summaryListeners.size && !detailListeners.size) {
      return
    }
    const fieldRevision = ++revision
    if (knownConnection === 'offline') {
      setOffline(fieldRevision)
      return
    }
    const connection = knownConnection ? available(knownConnection) : loading
    publish({
      revision: fieldRevision,
      summary: { connection, signal: loading, publicIp: unavailable },
      publicIp: resetPublicIp(connection),
      localIp: detailListeners.size ? loading : unavailable,
    })
    if (canApply(fieldRevision)) {
      void loadSignal(fieldRevision, knownConnection)
    }
    if (canApply(fieldRevision) && detailListeners.size) {
      void loadLocalIp(fieldRevision)
    }
  }

  function subscribe(listeners: Set<Listener>, listener: Listener) {
    const subscribed = summaryListeners.size + detailListeners.size > 0
    const needsLocalIp = listeners === detailListeners && !detailListeners.size
    const notify = (snapshot: NetworkDetails) => listener(snapshot)
    listeners.add(notify)
    const previousRevision = revision
    if (!subscribed) {
      stopConnection = deps.subscribeConnection(refresh)
    }
    if ((!subscribed || needsLocalIp) && previousRevision === revision) {
      refresh()
    }
    else if (subscribed) {
      notify(details)
    }
    return () => {
      if (!listeners.delete(notify)) {
        return
      }
      if (listeners === detailListeners && !detailListeners.size) {
        details = { ...details, publicIp: resetPublicIp(details.summary.connection) }
      }
      if (!summaryListeners.size && !detailListeners.size) {
        ++revision
        stopConnection?.()
        stopConnection = undefined
        details = initialNetworkDetails
      }
    }
  }

  function configurePublicIpReader(source?: PublicIpSource): void {
    if (publicIpSource !== source) {
      publicIpSource = source
      publish({ ...details, publicIp: resetPublicIp(details.summary.connection) })
    }
  }

  function setSpeedTestActive(active: boolean): void {
    if (speedTestActive !== active) {
      speedTestActive = active
      if (publicIpSource) {
        publish({ ...details, publicIp: resetPublicIp(details.summary.connection) })
      }
    }
  }

  function beginPublicIpLookup(): void {
    if (!publicIpSource || !detailListeners.size || details.publicIp.status !== 'pending') {
      return
    }
    void lookupPublicIp()
  }

  async function lookupPublicIp(): Promise<void> {
    const source = publicIpSource
    if (!source) {
      return
    }
    const lookupRevision = ++publicIpRevision
    publish({ ...details, publicIp: loading })
    if (publicIpRevision !== lookupRevision) {
      return
    }

    let address: string | null = null
    try {
      const request = source.read()
      if (publicIpRevision === lookupRevision) {
        publicIpRequest = request
      }
      else {
        void request.promise.catch(() => {})
        request.abort()
        return
      }
      address = publicIp(await request.promise)
    }
    catch {
      address = null
    }
    if (publicIpRevision === lookupRevision) {
      publicIpRequest = undefined
      publish({ ...details, publicIp: fieldFrom(address) })
    }
  }

  async function copyAddress(field: IpField): Promise<CopyIpResult> {
    const isPublic = field === 'publicIp'
    const address = isPublic ? details.publicIp : details.localIp
    if (address.status !== 'available' || !detailListeners.size) {
      return 'unavailable'
    }
    const copyRevision = isPublic ? publicIpRevision : revision
    const copied = await read(async () => {
      await deps.copyText(address.value)
      return true
    })
    if ((isPublic ? publicIpRevision : revision) !== copyRevision || !detailListeners.size) {
      return 'stale'
    }
    return copied ? 'copied' : 'failed'
  }

  return {
    refresh: () => refresh(),
    configurePublicIpReader,
    setSpeedTestActive,
    subscribeSummary: (listener: (summary: NetworkSummary) => void) =>
      subscribe(summaryListeners, snapshot => listener(snapshot.summary)),
    subscribeDetails: (listener: Listener) => subscribe(detailListeners, listener),
    copyAddress,
  }
}

const connectionLabels: Record<ConnectionType, string> = {
  'wifi': 'Wi-Fi',
  '2g': '2G',
  '3g': '3G',
  '4g': '4G',
  '5g': '5G',
  'unknown': '未知',
  'offline': '离线',
}

export function formatNetworkField<T>(field: NetworkField<T>, format: (value: T) => string = String): string {
  if (field.status === 'available') {
    return format(field.value)
  }
  return field.status === 'loading' ? '读取中' : '暂不可用'
}

export function formatConnectionType(type: ConnectionType): string {
  return connectionLabels[type]
}

const publicIpLabels: Record<Exclude<PublicIpField['status'], 'available'>, string> = {
  disabled: '暂不可用',
  checking: '获取中…',
  pending: '获取中…',
  offline: '离线时不可用',
  paused: '测速中暂停',
  loading: '获取中…',
  unavailable: '暂不可用',
}

/**
 * 公网出口字段的展示文案。`paused` 必须与读取失败的「暂不可用」分开：
 * 测速期间暂停不是读取失败，共用一句文案会让用户以为查询坏了，也不能表达测速结束后
 * 会自动恢复。新增状态时先补这张表，文案集中在这里，页面不再各自维护一份。
 */
export function formatPublicIpField(field: PublicIpField): string {
  return field.status === 'available' ? field.value : publicIpLabels[field.status]
}

export function formatSignalStrength(signal: SignalStrength): string {
  if (signal.unit === 'dBm') {
    return `${signal.value} dBm`
  }
  return signal.value > 0 && signal.value < 1 ? '<1%' : `${Math.round(signal.value)}%`
}

export function formatNetworkSummary(summary: NetworkSummary) {
  return {
    connection: formatNetworkField(summary.connection, formatConnectionType),
    signal: formatNetworkField(summary.signal, formatSignalStrength),
    publicIp: formatNetworkField(summary.publicIp),
  }
}
