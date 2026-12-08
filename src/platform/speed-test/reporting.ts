import type { ReportingBinding, ReportingFailureKind, ReportingPorts } from '../../features/result-reporting/contracts.ts'
import type { V1Completion } from '../../features/speed-test/home/v1-round.ts'

// 首页组合层要求的可信上报端口：测量组合（`startMeasurement`）由启动该轮的组合层自己完成，
// 其余端口必须由宿主层按身份、出站和数值政策注入，页面与候选都不能补建。
export interface TrustedReporting extends Omit<ReportingPorts, 'startMeasurement'> {
  readonly appId: string
  readonly deployment: string
  readonly resolveApprovedMethod: (binding: ReportingBinding, completion: V1Completion) => string | undefined
  readonly subscribeInvalidation: (invalidate: () => void) => () => void
  /**
   * 最近一次上报未完成的分类（授权被拒或出站失败）。结果区据此说明为什么这轮没有保存回执：
   * 只有「没有回执」而没有原因，用户无法判断该登录、该重试还是该换网络。
   */
  readonly lastReportingFailure: () => ReportingFailureKind | undefined
}

export interface ReportingPolicy {
  /** 提交窗：完成后超过它就不该再发。 */
  readonly maxSubmitAgeMs: number
  /** 已发出原动作的回执可查证期。 */
  readonly receiptWindowMs: number
}
/**
 * Hub 定稿契约把提交窗并入 `results.retention_ms`（默认 30 天），回执窗由 `results.receipt_ttl_ms`
 * 决定（默认 7 天）。这两个值是契约默认窗，不是测试夹具：部署把窗口调小时，这里只会更早放弃
 * 提交或查证，不会延长等待；换成别的窗口必须由部署装配显式注入，不在本模块读取本机缓存或页面值。
 */
export const REPORTING_POLICY_DEFAULTS: ReportingPolicy = Object.freeze({
  maxSubmitAgeMs: 30 * 24 * 60 * 60 * 1_000,
  receiptWindowMs: 7 * 24 * 60 * 60 * 1_000,
})

/**
 * 读数上限与 `results.max_download_bps` / `max_upload_bps` / `max_latency_ms` 的契约默认值一致：
 * 下载 8e9 bit/s、上传 8e8 bit/s、时延 6000 ms。Hub 侧仍是最终判定，超出的轮次由服务端拒绝；
 * 本端按同一组默认值先行过滤，避免把明确不合格的读数发出。
 */
export const REPORTING_READING_LIMITS = Object.freeze({
  maxDownloadBps: 8_000_000_000,
  maxUploadBps: 800_000_000,
  maxLatencyMs: 6_000,
})
