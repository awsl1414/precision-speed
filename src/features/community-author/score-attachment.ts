import type { ScoreReport, ScoreReportAttachment } from '../community/score-report.ts'
import type { OwnResultsTask } from '../history/hub-results-client.ts'
import type { OwnResultsPage } from '../history/hub-results-contract.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import { formatScoreAttachmentReadings, scoreAttachmentSourceLabel } from '../community/score-attachment.ts'
import { buildScoreReport } from '../community/score-report.ts'
import { formatHistoryTime } from '../history/format.ts'

/**
 * 可选作帖附件的成绩。
 *
 * 数据源是 Hub 的 `GET /me/results`（契约 3.2），不是本机历史：附件按契约第 6 节引用
 * `{resultId, expectedRevision}`，而本机记录没有服务端 `resultId`，本来就无法被引用。
 * `report` 就是发帖时要带上的引用；读数只用于选择器展示。
 */
export interface ScoreAttachmentCandidate {
  readonly report: ScoreReport
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

/** `hubHistoryResults` 里本工位需要的唯一能力：列出本人私存成绩。 */
export interface ScoreAttachmentSource {
  readonly list: (input?: { limit?: number }) => OwnResultsTask<OwnResultsPage>
}

export type ScoreAttachmentList
  = | { readonly status: 'ready', readonly value: readonly ScoreAttachmentCandidate[] }
    | { readonly status: 'read-failed' }

/**
 * 列出可作为附件的本人私存成绩。
 *
 * - 未登录（`AUTH_REQUIRED`）或成绩域未装配（`NOT_IMPLEMENTED`/`NOT_FOUND`）时返回空表：
 *   这类状态下没有可引用的成绩，页面因此隐藏入口，而不是给一个必然失败的按钮。
 * - 其它失败（传输、协议、限流）按「读取失败」交给页面重试，不伪装成「没有记录」。
 * - 已到期或 `resultRevision` 形状不可用的行直接跳过：发出去也只会得到 `invalid_input`。
 */
export async function listScoreAttachments(
  source: ScoreAttachmentSource,
  now = Date.now(),
): Promise<ScoreAttachmentList> {
  const result = await source.list({ limit: 20 }).result
  if (!result.ok) {
    const code = result.error.code
    if (code === 'AUTH_REQUIRED' || code === 'NOT_IMPLEMENTED' || code === 'NOT_FOUND') {
      return { status: 'ready', value: [] }
    }
    return { status: 'read-failed' }
  }

  const candidates: ScoreAttachmentCandidate[] = []
  for (const item of result.value.items) {
    const report = buildScoreReport(item.resultId, item.resultRevision)
    if (!report || item.retainedUntilMs <= now) {
      continue
    }
    candidates.push({
      report,
      completedAtMs: item.summary.completedAtMs,
      downloadBps: item.summary.downloadBps,
      uploadBps: item.summary.uploadBps,
      latencyMs: item.summary.latencyMs,
    })
  }
  return { status: 'ready', value: candidates }
}

export function presentScoreAttachment(candidate: ScoreAttachmentCandidate, unit: SpeedUnit): ScoreAttachmentView {
  return {
    id: candidate.report.resultId,
    // 附件快照不含节点与网络（D-06），选择器用完成时刻区分同一天的多条记录。
    byline: formatHistoryTime(candidate.completedAtMs),
    ...formatScoreAttachmentReadings(candidate, unit),
  }
}

export function presentConfirmedScoreAttachment(attachment: ScoreReportAttachment, unit: SpeedUnit): ScoreAttachmentView {
  return {
    id: 'confirmed',
    byline: scoreAttachmentSourceLabel,
    ...formatScoreAttachmentReadings(attachment, unit),
  }
}

export interface ScoreAttachmentView extends ReturnType<typeof formatScoreAttachmentReadings> {
  id: string
  byline: string
  completedAt?: string
}
