import type { ReportingFailureKind } from '../../result-reporting/contracts.ts'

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
  /**
   * 成功态下恒为 `true`：入口常驻，用户才知道有「公开成绩」这项能力，也才会遇到登录提示。
   * 它只表示“可以点”，不代表本轮已保存到远端——能不能直接进公开预览看 `resultId`。
   */
  readonly canOpenPublicPreview?: boolean
  /**
   * 公开预览要的是私存 `resultId`，不是本机轮次键：只有记录上真的带着保存回执才会给出。
   * 缺失即“本轮未保存到远端”（保存失败、部署关停、仍在途）：入口仍然显示，
   * 点击时先登录，再由结果区说明缺少保存回执，不能用本机轮次键凑一个预览目标。
   * `roundId` 还被「重试对比」使用，语义保持本机轮次不变。
   */
  readonly resultId?: string
  /**
   * 本轮没有远端保存回执时的原因分类。只有真的缺少回执才下发；有回执或未接入上报时不下发。
   * 页面据此给出可执行的下一步，而不是一律说「没有保存回执」。
   */
  readonly reportingFailure?: ReportingFailureKind
  readonly publicationAction?: 'publish' | 'withdraw'
}

export type SpeedTestConnectingStage = 'searching' | 'connecting'
