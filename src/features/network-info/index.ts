import type { ConnectionType, SpeedTestDependencies } from '../speed-test/index.ts'
import { readIpAddress } from './ip-address.ts'

export type NetworkField<T>
  = | { readonly status: 'loading' }
    | { readonly status: 'available', readonly value: T }
    | { readonly status: 'unavailable' }

export interface SignalStrength {
  readonly value: number
  readonly unit: '%' | 'dBm'
}

export interface NetworkSummary {
  readonly connection: NetworkField<ConnectionType>
  readonly signal: NetworkField<SignalStrength>
  readonly publicIp: NetworkField<string>
}

export interface NetworkDetails {
  readonly revision: number
  readonly summary: NetworkSummary
  readonly localIp: NetworkField<string>
}

export type IpField = 'publicIp' | 'localIp'
export type CopyIpResult = 'copied' | 'failed' | 'unavailable' | 'stale'
export type ReadPublicIp = () => Promise<string | null>

interface NetworkInformationDependencies extends Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'> {
  readonly readSignal: (connection: ConnectionType) => Promise<SignalStrength | null>
  readonly readPublicIp?: ReadPublicIp
  readonly readLocalIp: () => Promise<string | null>
  readonly copyText: (text: string) => Promise<void>
}

const loading = { status: 'loading' } as const
const unavailable = { status: 'unavailable' } as const

export const initialNetworkDetails: NetworkDetails = {
  revision: 0,
  summary: { connection: loading, signal: loading, publicIp: loading },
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
  }

  function canApply(fieldRevision: number) {
    const { connection } = details.summary
    return revision === fieldRevision && !(connection.status === 'available' && connection.value === 'offline')
  }

  function setOffline(fieldRevision: number) {
    publish({
      revision: fieldRevision,
      summary: { connection: available('offline'), signal: unavailable, publicIp: unavailable },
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
      publish({ ...details, summary: { ...details.summary, connection: available(connection) } })
    }
    if (!canApply(fieldRevision)) {
      return
    }
    const signal = await read(() => deps.readSignal(connection))
    if (canApply(fieldRevision)) {
      publish({ ...details, summary: { ...details.summary, signal: fieldFrom(signal) } })
    }
  }

  async function loadPublicIp(fieldRevision: number, reader: ReadPublicIp) {
    const address = readIpAddress(await read(reader))
    if (canApply(fieldRevision)) {
      publish({ ...details, summary: { ...details.summary, publicIp: fieldFrom(address) } })
    }
  }

  async function loadLocalIp(fieldRevision: number) {
    const address = readIpAddress(await read(deps.readLocalIp))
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
    publish({
      revision: fieldRevision,
      summary: {
        connection: knownConnection ? available(knownConnection) : loading,
        signal: loading,
        publicIp: deps.readPublicIp ? loading : unavailable,
      },
      localIp: detailListeners.size ? loading : unavailable,
    })
    if (canApply(fieldRevision)) {
      void loadSignal(fieldRevision, knownConnection)
    }
    if (canApply(fieldRevision) && deps.readPublicIp) {
      void loadPublicIp(fieldRevision, deps.readPublicIp)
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
      if (listeners.delete(notify) && !summaryListeners.size && !detailListeners.size) {
        ++revision
        stopConnection?.()
        stopConnection = undefined
        details = initialNetworkDetails
      }
    }
  }

  async function copyAddress(field: IpField): Promise<CopyIpResult> {
    const address = field === 'publicIp' ? details.summary.publicIp : details.localIp
    if (address.status !== 'available' || !detailListeners.size) {
      return 'unavailable'
    }
    const copyRevision = revision
    const copied = await read(async () => {
      await deps.copyText(address.value)
      return true
    })
    if (revision !== copyRevision || !detailListeners.size) {
      return 'stale'
    }
    return copied ? 'copied' : 'failed'
  }

  return {
    refresh: () => refresh(),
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

export function formatSignalStrength(signal: SignalStrength): string {
  return signal.unit === '%' ? `${signal.value}%` : `${signal.value} dBm`
}

export function formatNetworkSummary(summary: NetworkSummary) {
  return {
    connection: formatNetworkField(summary.connection, formatConnectionType),
    signal: formatNetworkField(summary.signal, formatSignalStrength),
    publicIp: formatNetworkField(summary.publicIp),
  }
}
