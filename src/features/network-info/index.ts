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
 * 信号强度读不到时的原因分类。页面按分类给出可执行的下一步：
 * `permission-denied` 需要用户授权，`location-off` / `wifi-off` 需要打开系统开关，
 * `incomplete` 是 Wi-Fi 已连接但系统没给强度（`errCode: 12010` 或成功回执里没有可用值）。
 * 四者都不能塌成一句「暂不可用」，否则用户会反复刷新一个本就不会通过的接口。
 */
export type SignalFailureReason = 'permission-denied' | 'location-off' | 'wifi-off' | 'incomplete'

/**
 * 一次信号强度读取的宿主结果。与局域网地址同一套思路：成功给值，失败带原因，
 * 原因能映射到用户可执行的下一步。
 */
export type SignalReading
  = | { readonly status: 'available', readonly strength: SignalStrength }
    | { readonly status: 'unavailable', readonly reason?: SignalFailureReason }

/**
 * 局域网地址的宿主回执。把「宿主没有该接口」「调用失败」「返回空值」分开报告：
 * 三种原因在页面上分别对应「设备不支持」「读取失败」「暂不可用」，排障时也必须能分辨。
 * 地址是否可用（含占位值与非法形态）仍由 `readIpAddress` 判定，不在此处放行。
 */
export type LocalIpReading
  = | { readonly status: 'available', readonly address: string }
    | { readonly status: 'unsupported' }
    | { readonly status: 'empty' }
    | { readonly status: 'failed', readonly errMsg: string }

/** 局域网地址读不到时的宿主回执原因；页面按三种不同结论呈现，不共用一句「暂不可用」。 */
export type LocalIpFailure = Exclude<LocalIpReading, { status: 'available' }>

/**
 * 局域网地址字段。除了通用的读取中 / 有值 / 暂不可用，还保留宿主回执给出的两个原因：
 * `unsupported` 是当前设备没有该能力（刷新也没用），`failed` 是本次调用失败（可重试）。
 * 三者混成一句「暂不可用」会让用户无法判断要不要再试，也无法从页面分辨责任方。
 */
export type LocalIpField
  = | NetworkField<string>
    | { readonly status: 'unsupported' }
    | { readonly status: 'failed' }

/**
 * 首页只订阅这份摘要。两个地址都从 `details` 同步过来（见 `publish`），而不是另发一次查询：
 * 首页与详情页共用同一份数据，不存在只有详情页才读的路径。
 */
export interface NetworkSummary {
  readonly connection: NetworkField<ConnectionType>
  readonly signal: NetworkField<SignalStrength>
  /** 信号读不到时的原因分类；只有 `signal` 为 `unavailable` 时才可能出现。 */
  readonly signalReason?: SignalFailureReason
  readonly publicIp: NetworkField<string>
  readonly localIp: LocalIpField
}

export interface NetworkDetails {
  readonly revision: number
  readonly summary: NetworkSummary
  readonly publicIp: PublicIpField
  readonly localIp: LocalIpField
}

// 公网出口地址默认展示（D-07）：条件满足时进入 pending 并立即自动发起查询，
// 没有「等用户点按」的停留态。pending 只在一个同步回合内存在，页面按「获取中」呈现。
// 测速状态不作为这个字段的输入：取消暂停后没有「测速中」这种中间态，也不保留分支。
export type PublicIpField
  = | { readonly status: 'disabled' }
    | NetworkField<string>
    | { readonly status: 'checking' | 'pending' | 'offline' }

export type IpField = 'publicIp' | 'localIp'
export type CopyIpResult = 'copied' | 'failed' | 'unavailable' | 'stale'

export interface PublicIpSource {
  readonly read: () => SpeedTestRequest<string | null>
}

interface NetworkInformationDependencies extends Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection'> {
  readonly readSignal: (connection: ConnectionType) => Promise<SignalReading>
  readonly readLocalIp: () => Promise<LocalIpReading>
  readonly copyText: (text: string) => Promise<void>
}

const loading = { status: 'loading' } as const
const unavailable = { status: 'unavailable' } as const

export const initialNetworkDetails: NetworkDetails = {
  revision: 0,
  summary: { connection: loading, signal: loading, publicIp: unavailable, localIp: loading },
  publicIp: { status: 'disabled' },
  localIp: loading,
}

function available<T>(value: T): NetworkField<T> {
  return { status: 'available', value }
}

function fieldFrom<T>(value: T | null): NetworkField<T> {
  return value === null ? unavailable : available(value)
}

/** 摘要里的公网地址：只有取得地址与读取中两种状态，其余原因（未装配、离线）都按暂不可用呈现。 */
function summaryPublicIp(field: PublicIpField): NetworkField<string> {
  if (field.status === 'available') {
    return available(field.value)
  }
  return field.status === 'loading' || field.status === 'checking' || field.status === 'pending' ? loading : unavailable
}

// 摘要字段有真实值才算变化，避免每次 publish 都换新对象，把所有摘要订阅者都叫醒。
function sameAddress(a: { readonly status: string, readonly value?: string }, b: { readonly status: string, readonly value?: string }): boolean {
  return a.status === b.status && a.value === b.value
}

/**
 * 宿主回执到展示字段的映射。地址能否展示仍由本层校验：`0.0.0.0`、全零和非法形态按未读到
 * 处理，不把占位值或错误值当成实测地址；同时保留「设备不支持」与「读取失败」两个独立结论。
 * `null` 是读取本身抛错，与宿主回调失败同样归为读取失败。
 */
function localIpField(reading: LocalIpReading | null): LocalIpField {
  if (!reading) {
    return { status: 'failed' }
  }
  if (reading.status === 'available') {
    const address = readIpAddress(reading.address)
    return address ? available(address) : unavailable
  }
  if (reading.status === 'unsupported' || reading.status === 'failed') {
    return { status: reading.status }
  }
  return unavailable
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
  // 需要重新读取：首次进入，或上一次切网后还没有页面看过。
  // 页面来回切换不置位，所以重进页面只展示已取得的地址（见规格「刷新只由切网与用户主动操作触发」）。
  let reread = true
  let rereadConnection: ConnectionType | undefined

  function hasListeners() {
    return summaryListeners.size + detailListeners.size > 0
  }

  // 摘要里的两个地址始终跟 details 走：调用方只写一次，不存在「详情有值、摘要恒不可用」的分叉。
  function syncSummary(next: NetworkDetails): NetworkDetails {
    const publicIp = summaryPublicIp(next.publicIp)
    const { localIp } = next
    if (sameAddress(next.summary.publicIp, publicIp) && sameAddress(next.summary.localIp, localIp)) {
      return next
    }
    return { ...next, summary: { ...next.summary, publicIp, localIp } }
  }

  function publish(next: NetworkDetails) {
    const merged = syncSummary(next)
    const summaryChanged = details.summary !== merged.summary
    details = merged
    const listeners = summaryChanged ? [...summaryListeners, ...detailListeners] : [...detailListeners]
    for (const listener of listeners) {
      if (details !== merged) {
        break
      }
      if (summaryListeners.has(listener) || detailListeners.has(listener)) {
        listener(merged)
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

  // 作废代次并释放在途查询：切网、重新读取或配置变化后，迟到的旧回执不再落到页面上。
  function invalidatePublicIp(): void {
    ++publicIpRevision
    const pending = publicIpRequest
    publicIpRequest = undefined
    try {
      pending?.abort()
    }
    catch {
      // 代次已失效，即使宿主释放失败也不接收旧回执。
    }
  }

  function resetPublicIp(connection: NetworkField<ConnectionType>): PublicIpField {
    invalidatePublicIp()
    if (!publicIpSource) {
      return initialNetworkDetails.publicIp
    }
    if (connection.status === 'available' && connection.value === 'offline') {
      return { status: 'offline' }
    }
    return { status: connection.status === 'loading' ? 'checking' : 'pending' }
  }

  function setOffline(fieldRevision: number) {
    const connection = available<ConnectionType>('offline')
    publish({
      revision: fieldRevision,
      summary: { connection, signal: unavailable, publicIp: unavailable, localIp: unavailable },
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
      // 读不到时一并下发原因分类：页面据此给出「去开定位」「去开 Wi-Fi」而不是笼统的「暂不可用」。
      publish({
        ...details,
        summary: {
          ...details.summary,
          signal: signal?.status === 'available' ? available(signal.strength) : unavailable,
          signalReason: signal?.status === 'unavailable' ? signal.reason : undefined,
        },
      })
    }
  }

  async function loadLocalIp(fieldRevision: number) {
    const reading = await read(deps.readLocalIp)
    const field = localIpField(reading)
    // 没有订阅者时也写入：地址是页面共用的缓存，重进页面直接展示，不再重读。
    if (canApply(fieldRevision)) {
      publish({ ...details, localIp: field })
    }
  }

  function refresh(knownConnection?: ConnectionType) {
    if (!hasListeners()) {
      return
    }
    reread = false
    rereadConnection = undefined
    const fieldRevision = ++revision
    if (knownConnection === 'offline') {
      setOffline(fieldRevision)
      return
    }
    const connection = knownConnection ? available(knownConnection) : loading
    publish({
      revision: fieldRevision,
      summary: { connection, signal: loading, publicIp: unavailable, localIp: loading },
      publicIp: resetPublicIp(connection),
      localIp: loading,
    })
    if (canApply(fieldRevision)) {
      void loadSignal(fieldRevision, knownConnection)
      void loadLocalIp(fieldRevision)
    }
  }

  // 切网是唯一的外部触发点。页面在时立即清空并重读；页面都不在时只作废在途回执，
  // 等下一次订阅再读，避免离开过页面就丢掉这次切换。
  function connectionChanged(connection: ConnectionType) {
    reread = true
    rereadConnection = connection
    if (hasListeners()) {
      refresh(connection)
      return
    }
    ++revision
    invalidatePublicIp()
  }

  function subscribe(listeners: Set<Listener>, listener: Listener) {
    const notify = (snapshot: NetworkDetails) => listener(snapshot)
    listeners.add(notify)
    const previous = details
    // 连接监听跨页面保留：页面来回切换不再重读地址，切网仍能被察觉并清空重读。
    stopConnection ??= deps.subscribeConnection(connectionChanged)
    if (reread) {
      const connection = rereadConnection
      refresh(connection)
    }
    else if (details === previous) {
      // 订阅连接时宿主可能同步回放一次连接事件，那个分支已经通过 publish 通知过，不重复通知。
      notify(details)
    }
    return () => {
      // 取消订阅只停止通知，不清空已取得的地址、不解绑连接监听。
      listeners.delete(notify)
    }
  }

  function configurePublicIpReader(source?: PublicIpSource): void {
    if (publicIpSource !== source) {
      publicIpSource = source
      publish({ ...details, publicIp: resetPublicIp(details.summary.connection) })
    }
  }

  function beginPublicIpLookup(): void {
    // 摘要订阅也要发起：首页展示与详情页同一份公网地址，不保留「只有详情页才查」的路径。
    if (!publicIpSource || !hasListeners() || details.publicIp.status !== 'pending') {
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

const localIpLabels: Record<'unsupported' | 'failed', string> = {
  unsupported: '设备不支持',
  failed: '读取失败',
}

/**
 * 局域网地址字段的展示文案。「设备不支持」与「读取失败」必须分开：前者刷新无用，
 * 后者可重试，共用「暂不可用」会让用户反复刷新一个本就不会通过的接口。
 */
export function formatLocalIpField(field: LocalIpField): string {
  if (field.status === 'available') {
    return field.value
  }
  if (field.status === 'unsupported' || field.status === 'failed') {
    return localIpLabels[field.status]
  }
  return field.status === 'loading' ? '读取中' : '暂不可用'
}

const publicIpLabels: Record<Exclude<PublicIpField['status'], 'available'>, string> = {
  disabled: '暂不可用',
  checking: '获取中…',
  pending: '获取中…',
  offline: '离线时不可用',
  loading: '获取中…',
  unavailable: '暂不可用',
}

/**
 * 公网出口字段的展示文案。字段只有读取中、有效地址和未取得三种结论，测速不是这个字段的输入，
 * 因此既没有暂停态，也不需要一条只在测速期间出现的文案（见规格「两个 IP 始终显示，不因测速暂停」）。
 * 新增状态时先补这张表，文案集中在这里，页面不再各自维护一份。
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

const signalFailureLabels: Record<SignalFailureReason, string> = {
  'permission-denied': '未授权',
  'location-off': '定位未开',
  'wifi-off': 'Wi-Fi 未开',
  // 不写「读取失败」：`incomplete` 既可能是宿主 fail（12010），也可能是调用成功但回执里没有
  // 可用强度，两种情形下 Wi-Fi 都是连着的。说成「失败」会让用户以为要修网络。
  'incomplete': '系统未提供',
}

/**
 * 信号强度字段的展示文案。有原因分类时给短标签而不是「暂不可用」：
 * 「未授权」「定位未开」直接告诉用户要做什么，而刷新是没用的。
 */
export function formatSignalField(field: NetworkField<SignalStrength>, reason?: SignalFailureReason): string {
  if (field.status === 'available') {
    return formatSignalStrength(field.value)
  }
  if (field.status === 'unavailable' && reason) {
    return signalFailureLabels[reason]
  }
  return field.status === 'loading' ? '读取中' : '暂不可用'
}

const signalFailureHints: Record<SignalFailureReason, string> = {
  'permission-denied': '需要允许使用位置信息才能读取 Wi-Fi 信号强度：在微信的小程序设置里打开「位置信息」后点「刷新」。',
  'location-off': '系统定位没有打开，读不到 Wi-Fi 信号强度：在手机设置里打开定位后点「刷新」。',
  'wifi-off': 'Wi-Fi 没有打开，读不到 Wi-Fi 信号强度：打开 Wi-Fi 后点「刷新」。',
  // 两种来源（12010 与成功回执无可用值）共用一句：对用户是同一件事，Wi-Fi 已连接、系统不给强度。
  // 第二步针对 Android 的常见限制：位置权限为「模糊位置」时系统不返回 Wi-Fi 详情，改成精确位置再刷新。
  'incomplete': 'Wi-Fi 已连接，但系统没有提供信号强度。可以点「刷新」重试；Android 上还可在系统设置里把微信的位置权限改为「精确位置」后刷新。',
}

/** 信号强度的可执行提示；没有原因分类时不编造一句「请重试」。 */
export function formatSignalFailureHint(reason: SignalFailureReason | undefined): string | undefined {
  return reason ? signalFailureHints[reason] : undefined
}

export function formatNetworkSummary(summary: NetworkSummary) {
  return {
    connection: formatNetworkField(summary.connection, formatConnectionType),
    signal: formatSignalField(summary.signal, summary.signalReason),
    publicIp: formatNetworkField(summary.publicIp),
    localIp: formatLocalIpField(summary.localIp),
  }
}
