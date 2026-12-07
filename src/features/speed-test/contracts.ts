export type ConnectionType = 'wifi' | '2g' | '3g' | '4g' | '5g' | 'unknown' | 'offline'
export type SpeedTestNetworkType = Exclude<ConnectionType, 'offline'>

export interface SpeedTestClock {
  readonly now: () => number
  readonly calendarNow: () => number
  readonly schedule: (delayMs: number, callback: () => void) => () => void
}

export interface SpeedTestRequest<T> {
  readonly promise: Promise<T>
  readonly abort: () => void
}

// 运行态实时读数上报：测量实现在收到数据块或上传回执时，按累计字节与该方向已用耗时回调。
// 消费方只把它换算成仪表盘读数（`SpeedTestRunningState.reading`）；方向读数仍只由测量
// 结束时的结算产出，两条路径互不写入对方的字段。
export type SpeedTestProgressReporter = (bytes: number, elapsedMs: number) => void

// 本方向的传输状态：有请求在途即为 true，全部在途请求结束即为 false。只在状态变化时回调。
// 它存在的原因是宿主对带 `Content-Length`、无 `Transfer-Encoding: chunked` 的响应不回调分块，
// 一整段传输期间没有任何字节样本。消费方只有拿到这个状态，才能区分「宿主没回调」与
// 「真的没有传输」，而不是靠「多久没收到样本」推断读数是否失效。
export type SpeedTestTransferReporter = (transferring: boolean) => void

export interface SpeedTestRequestContext {
  readonly roundId: string
  readonly seq: number
  readonly timeoutMs: number
}

export interface SpeedTestLatencySample {
  readonly elapsedMs: number
}

export interface SpeedTestThroughputSample extends SpeedTestLatencySample {
  readonly bytes: number
}

export type SpeedTestChannelFailureKind = 'timeout' | 'aborted' | 'network' | 'http' | 'protocol' | 'unconfigured' | 'rate-limited'

export interface SpeedTestChannelFailure {
  readonly kind: SpeedTestChannelFailureKind
}

export interface SpeedTestChannel {
  readonly id: string
  readonly ping: (context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestLatencySample>
  readonly download: (bytes: number, context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestThroughputSample>
  readonly upload: (bytes: number, context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestThroughputSample>
}

// 适配器和候选清单共用 GB/T 2260 的前两位，避免同一省份因别名不同而分组。
export type MainlandProvinceCode
  = | '11' | '12' | '13' | '14' | '15' | '21' | '22' | '23'
    | '31' | '32' | '33' | '34' | '35' | '36' | '37'
    | '41' | '42' | '43' | '44' | '45' | '46'
    | '50' | '51' | '52' | '53' | '54' | '61' | '62' | '63' | '64' | '65'

export type SpeedTestCarrier = 'telecom' | 'unicom' | 'mobile' | 'cernet' | 'cbn-mobile' | 'cbn-fixed'

export interface EgressHint {
  readonly province: MainlandProvinceCode | null
  readonly carrier: SpeedTestCarrier | null
}

export type SpeedTestTrafficProfile = 'wifi' | 'conservative'

export interface SpeedTestCandidateProfile {
  readonly methodId: string
  readonly channel: SpeedTestChannel
}

export interface SpeedTestCandidate {
  readonly nodeId: string
  readonly label: string
  readonly province: MainlandProvinceCode | null
  readonly carrier: SpeedTestCarrier | null
  readonly profiles: Readonly<Partial<Record<SpeedTestTrafficProfile, SpeedTestCandidateProfile>>>
}

export interface SpeedTestStartOptions {
  readonly useIpHint?: boolean
}

type SpeedTestCandidateSource = {
  readonly fetchCandidates: (
    networkType: SpeedTestNetworkType,
    useIpHint: boolean,
    context: SpeedTestRequestContext,
  ) => SpeedTestRequest<readonly SpeedTestCandidate[]>
  readonly readCandidates?: never
  readonly lookupEgress?: never
} | {
  readonly fetchCandidates?: never
  readonly readCandidates: () => readonly SpeedTestCandidate[]
  readonly lookupEgress?: (context: SpeedTestRequestContext) => SpeedTestRequest<EgressHint>
}

export type SpeedTestDependencies = SpeedTestCandidateSource & {
  readonly clock: SpeedTestClock
  // 业务上报使用同一轮次 ID 去重，装配层负责提供跨会话唯一的标识。
  readonly createRoundId: () => string
  readonly readConnection: () => Promise<ConnectionType>
  // 由平台层识别连接变化。同一网络类型的切换也会中止本轮，初始快照通过 readConnection 提供。
  readonly subscribeConnection: (onChange: (type: ConnectionType) => void) => () => void
  readonly onSuccess?: (result: SpeedTestMeasuredResult) => void | Promise<void>
}

export interface SpeedTestMetrics {
  readonly latencyMs: number
  readonly downloadMbps: number
  readonly uploadMbps: number
}

export interface SpeedTestResult extends SpeedTestMetrics {
  readonly id: string
  // 旧历史仍按通道标识读取，新成绩按节点和测量口径识别。
  readonly channelId: string
  readonly nodeId?: string
  readonly nodeLabel?: string
  readonly methodId?: string
  readonly completedAt: number
  readonly networkType: SpeedTestNetworkType
}

export interface SpeedTestMeasuredResult extends SpeedTestResult {
  readonly nodeId: string
  readonly nodeLabel: string
  readonly methodId: string
}

export type SpeedTestStopReason
  = | SpeedTestChannelFailureKind
    | 'no-node'
    | 'cancelled'
    | 'offline'
    | 'network-changed'
    | 'background'
    | 'timing'

export type SpeedTestPhase = 'connecting' | 'latency' | 'download' | 'upload'

export interface SpeedTestMeasurementDetails {
  readonly probeMs?: number
  readonly failedPhase?: Exclude<SpeedTestPhase, 'connecting'>
  readonly budgetLimited?: Readonly<Partial<Record<'download' | 'upload', true>>>
}

export interface SpeedTestRunningState extends SpeedTestMeasurementDetails {
  readonly status: 'running'
  readonly roundId: string
  readonly phase: SpeedTestPhase
  readonly checkingConnection?: true
  readonly waitingForCandidates?: true
  // 当前阶段的实时读数：延迟阶段为毫秒，下载/上传阶段为 Mbps；本阶段还没有可证实的
  // 数值时为 null，不填零。它只服务仪表盘展示，最终成绩看 `SpeedTestMetrics`。
  readonly reading: number | null
  readonly completed: Partial<SpeedTestMetrics>
}

export interface SpeedTestSucceeded extends SpeedTestMeasurementDetails {
  readonly status: 'succeeded'
  readonly roundId: string
  readonly result: SpeedTestMeasuredResult
}

export interface SpeedTestStopped extends SpeedTestMeasurementDetails {
  readonly status: 'stopped'
  readonly roundId: string
  readonly reason: SpeedTestStopReason
  readonly completed: Partial<SpeedTestMetrics>
}

export type SpeedTestOutcome = SpeedTestSucceeded | SpeedTestStopped
export type SpeedTestState = { readonly status: 'idle' } | SpeedTestRunningState | SpeedTestOutcome
export type SpeedTestListener = (state: SpeedTestState) => void

export interface SpeedTestSession {
  readonly getState: () => SpeedTestState
  readonly subscribe: (listener: SpeedTestListener) => () => void
  readonly start: (options?: SpeedTestStartOptions) => Promise<SpeedTestOutcome>
  readonly cancel: () => void
  readonly onAppHide: () => void
}
