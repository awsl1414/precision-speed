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
  readonly publicationAction?: 'publish' | 'withdraw'
}

export type SpeedTestConnectingStage = 'searching' | 'connecting'
