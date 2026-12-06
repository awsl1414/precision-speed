/**
 * 审阅与确认流程里 `INVALID` 的具体条件。
 * 这些失败共用一个错误码，页面文案也相同（都不需要改），但排查时必须分得清命中了哪个条件：
 * 「没签发过」「已经用过」「预览不满足」「过了窗口」「已有待查动作」处理方式完全不同。
 */
export type PublicationInvalidReason
  = | 'review-not-issued'
    | 'review-spent'
    | 'review-kind-mismatch'
    | 'review-expired'
    | 'preview-not-eligible'
    | 'preview-already-published'
    | 'preview-not-published'
    | 'preview-expired'
    | 'pending-receipt'
    | 'receipt-not-pending'

export interface PublicationInvalidEvent {
  /** 触发拒绝的审阅类型，或 `receipt`（按原动作查证时没有待查记录）。 */
  readonly kind: string
  readonly resultId: string
  readonly reason: PublicationInvalidReason
}

// 构建时设置 VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS=1 才输出，默认关闭：
// 正式包不在用户设备上留调试输出。宿主测试以纯 Node 加载本模块时没有
// `import.meta.env`，先探测再读。
export const publicationDiagnosticsEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS === '1'

/**
 * 输出一条 `INVALID` 的具体条件。用户看到的仍是同一句提示，这条记录只用于定位。
 * 用 `error` 级别：这是「操作被本地拒绝」的唯一线索，不随告警被过滤。
 */
export function reportPublicationInvalid(event: PublicationInvalidEvent): void {
  if (!publicationDiagnosticsEnabled) {
    return
  }
  // eslint-disable-next-line no-console -- 本地拒绝的唯一线索，开关与理由见上方说明。
  console.error(`[history] INVALID ${event.reason} kind=${event.kind} resultId=${event.resultId}`)
}
