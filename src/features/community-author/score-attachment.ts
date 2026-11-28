import type { ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { createSpeedHistory } from '../history/index.ts'
import type { RankingRegistration } from '../ranking/ranking-services.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import { formatHistoryTime, historyNetworkLabels } from '../history/format.ts'
import { toScoreReport } from '../ranking/report.ts'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'

export interface DraftScoreAttachment {
  readonly report: ScoreReportV1
  readonly nodeLabel: string
}

export function listScoreAttachments(
  history: Pick<ReturnType<typeof createSpeedHistory>, 'list'>,
  catalog: RankingRegistration,
  now = Date.now(),
) {
  const result = history.list()
  if (result.status === 'read-failed') {
    return result
  }

  const records: DraftScoreAttachment[] = []
  for (const record of result.value) {
    const report = toScoreReport(record, catalog)
    if (report && report.finishedAtMs <= now) {
      const nodeLabel = catalog.getCombination(report)?.nodeLabel
      if (nodeLabel) {
        records.push({ report, nodeLabel })
      }
    }
  }
  return { status: 'ready' as const, value: records }
}

export function presentScoreAttachment({ report, nodeLabel }: DraftScoreAttachment, unit: SpeedUnit) {
  const download = formatSpeed(report.downloadBps / 1_000_000, unit)
  const upload = formatSpeed(report.uploadBps / 1_000_000, unit)
  const latency = formatLatency(report.latencyMs)
  return {
    id: report.roundId,
    nodeLabel,
    completedAt: formatHistoryTime(report.finishedAtMs, ' · '),
    network: historyNetworkLabels[report.networkType],
    metrics: {
      download: { value: download, ariaLabel: `下载 ${download}` },
      upload: { value: upload, ariaLabel: `上传 ${upload}` },
      latency: { value: latency, ariaLabel: `请求延迟 ${latency}` },
    },
  }
}

export type ScoreAttachmentView = ReturnType<typeof presentScoreAttachment>
