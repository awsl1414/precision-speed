import { probeCapability } from '../../platform/hub/contract.ts'

// 契约第 6 节：发帖附件 `scoreReport` 是可选请求字段，把一条本人私存成绩作为帖子附件引用。
// 已设计、当前未交付：携带即 501 not_implemented（旧实现为 422 + issues[field=scoreReport]）。
// 前端先不提交该字段，但把调用形状固定在这里，后端落地后只需打开开关。

/** 请求形状：`expectedRevision` 是该成绩的 `resultRevision`，不透明，不解析为数字。 */
export interface ScoreReport {
  readonly resultId: string
  readonly expectedRevision: string
}

/**
 * 帖子公开投影里的附件快照。不含 `resultId`、`roundId`、节点、网络制式、IP、设备或原报告；
 * `source` 与榜单统一为 `userShare`。
 */
export interface ScoreReportAttachment {
  readonly source: 'userShare'
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OPAQUE = /^[\w.-]{1,128}$/

export function isScoreReport(value: unknown): value is ScoreReport {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const report = value as { readonly resultId?: unknown, readonly expectedRevision?: unknown }
  return typeof report.resultId === 'string' && UUID_V4.test(report.resultId)
    && typeof report.expectedRevision === 'string' && OPAQUE.test(report.expectedRevision)
    && Object.keys(value).length === 2
}

/**
 * 构造附件引用。`resultRevision` 来自私存 DTO 的 `resultRevision`（不透明令牌）。
 * 返回 undefined 表示这条记录不能作为附件（缺少可用的结果版本）。
 */
export function buildScoreReport(resultId: string, resultRevision: string): ScoreReport | undefined {
  const report = { resultId, expectedRevision: resultRevision }
  return isScoreReport(report) ? report : undefined
}

export type ScoreReportCapability = 'available' | 'absent' | 'not-implemented'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function marksScoreReportUnsupported(body: unknown): boolean {
  if (!record(body) || !record(body.details) || !Array.isArray(body.details.issues)) {
    return false
  }
  return body.details.issues.some(issue => record(issue) && issue.field === 'scoreReport' && issue.reason === 'unsupported')
}

/**
 * 能力探测：`501` 是能力未交付；旧实现用 `422 invalid_input` + `issues[field=scoreReport, reason=unsupported]`
 * 表达同一事实。两者都隐藏附件入口，后端落地后自动可用。
 */
export function scoreReportCapability(status: number, body: unknown): ScoreReportCapability {
  const capability = probeCapability(status)
  if (capability !== 'available') {
    return capability === 'absent' ? 'absent' : 'not-implemented'
  }
  return marksScoreReportUnsupported(body) ? 'not-implemented' : 'available'
}

export function scoreReportHidden(capability: ScoreReportCapability): boolean {
  return capability !== 'available'
}
