import type { ScoreReportV1 } from '../../../server/modules/ranking/model.ts'
import type { createSpeedHistory } from '../history/index.ts'
import type { RankingRegistration } from '../ranking/ranking-services.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import { formatScoreAttachmentReadings } from '../community/score-attachment.ts'
import { formatHistoryTime } from '../history/format.ts'
import { toScoreReport } from '../ranking/report.ts'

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
  return {
    id: report.roundId,
    nodeLabel,
    completedAt: formatHistoryTime(report.finishedAtMs, ' · '),
    ...formatScoreAttachmentReadings(report, unit),
  }
}

export type ScoreAttachmentView = ReturnType<typeof presentScoreAttachment>
