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

export type SpeedTestChannelFailureKind = 'timeout' | 'aborted' | 'network' | 'http' | 'protocol' | 'unconfigured'

export interface SpeedTestChannelFailure {
  readonly kind: SpeedTestChannelFailureKind
}

export interface SpeedTestChannel {
  readonly id: string
  readonly ping: (context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestLatencySample>
  readonly download: (bytes: number, context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestThroughputSample>
  readonly upload: (bytes: number, context: SpeedTestRequestContext) => SpeedTestRequest<SpeedTestThroughputSample>
}

export interface SpeedTestDependencies {
  readonly clock: SpeedTestClock
  // 同一 ID 用于服务请求和历史成绩，由装配层保证跨会话唯一并符合 HTTP v1 的 rid 格式。
  readonly createRoundId: () => string
  // 在开始时捕获当轮配置，后续配置变化留待下一轮。
  readonly openChannel: () => SpeedTestChannel | null
  readonly readConnection: () => Promise<ConnectionType>
  // 由平台层识别连接变化。同一网络类型的切换也会中止本轮，初始快照通过 readConnection 提供。
  readonly subscribeConnection: (onChange: (type: ConnectionType) => void) => () => void
  readonly onSuccess?: (result: SpeedTestResult) => void | Promise<void>
}

export interface SpeedTestMetrics {
  readonly latencyMs: number
  readonly downloadMbps: number
  readonly uploadMbps: number
}

export interface SpeedTestResult extends SpeedTestMetrics {
  readonly id: string
  // 改变测量口径后由通道配置提供新 ID，排行用它筛选可比成绩。
  readonly channelId: string
  readonly completedAt: number
  readonly networkType: SpeedTestNetworkType
}

export type SpeedTestStopReason
  = | SpeedTestChannelFailureKind
    | 'cancelled'
    | 'offline'
    | 'network-changed'
    | 'background'
    | 'timing'

export type SpeedTestPhase = 'connecting' | 'latency' | 'download' | 'upload'

export interface SpeedTestRunningState {
  readonly status: 'running'
  readonly roundId: string
  readonly phase: SpeedTestPhase
  readonly reading: number | null
  readonly completed: Partial<SpeedTestMetrics>
}

export interface SpeedTestSucceeded {
  readonly status: 'succeeded'
  readonly roundId: string
  readonly result: SpeedTestResult
}

export interface SpeedTestStopped {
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
  readonly start: () => Promise<SpeedTestOutcome>
  readonly cancel: () => void
  readonly onAppHide: () => void
}
