// 契约裁定：显式上传（`intent: "explicit"`）只绕过部署开关，仍受 30 天提交窗约束，
// 因此选择列表不展示超过提交窗的本地记录。提交窗就是保留期，
// 由 Hub 下发的 `retainedUntilMs` 表达——前端不写死 30 天这个数字。
export interface UploadCandidate {
  readonly resultId: string
  readonly resultRevision: string
  readonly completedAtMs: number
  readonly retainedUntilMs: number
}

export function isSelectableForUpload(
  record: { readonly retainedUntilMs: number, readonly resultRevision: string },
  now: number,
): boolean {
  return record.retainedUntilMs > now && record.resultRevision.length > 0
}

/**
 * 选择列表的过滤与排序：只保留仍在保留期内、且带可用结果版本的记录，
 * 按完成时间倒序（与 `GET /me/results` 的排序一致）。
 */
export function selectableForUpload<T extends UploadCandidate>(records: readonly T[], now: number): readonly T[] {
  return records
    .filter(record => isSelectableForUpload(record, now))
    .sort((a, b) => b.completedAtMs - a.completedAtMs || (a.resultId < b.resultId ? 1 : a.resultId > b.resultId ? -1 : 0))
}
