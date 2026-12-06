export type SpeedTestComparisonFeedback
  = | { readonly status: 'loading' }
    | { readonly status: 'failed', readonly canRetry?: boolean }
    | { readonly status: 'insufficient', readonly sampleCount: number, readonly queriedAt: number }
    | {
      readonly status: 'ready'
      readonly downloadPercentile: number
      readonly uploadPercentile: number
      readonly sampleCount: number
      readonly queriedAt: number
    }

export interface SpeedTestResultFeedback {
  readonly roundId: string
  readonly history?: 'saved' | 'failed'
  readonly comparison?: SpeedTestComparisonFeedback
  readonly canOpenPublicPreview?: boolean
  /**
   * 公开预览要的是私存 `resultId`，不是本机轮次键：只有记录上真的带着保存回执才会给出。
   * `roundId` 还被「重试对比」使用，语义保持本机轮次不变。
   */
  readonly resultId?: string
  readonly publicationAction?: 'publish' | 'withdraw'
}

export type SpeedTestConnectingStage = 'searching' | 'connecting'
