import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import { historyNetworkLabels } from '../history/format.ts'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'

type ScoreReadings = Pick<AuthorScoreAttachment, 'downloadBps' | 'uploadBps' | 'latencyMs' | 'networkType'>

const sourceLabels: Record<AuthorScoreAttachment['source'], string> = { userShared: '用户分享' }

export const scoreAttachmentReadingsNote = '延迟为请求延迟。设备读数未经测速服务独立验证。'

export function formatScoreAttachmentReadings(readings: ScoreReadings, unit: SpeedUnit) {
  const download = formatSpeed(readings.downloadBps / 1_000_000, unit)
  const upload = formatSpeed(readings.uploadBps / 1_000_000, unit)
  const latency = formatLatency(readings.latencyMs)
  return {
    network: historyNetworkLabels[readings.networkType],
    metrics: {
      download: { value: download, ariaLabel: `下载 ${download}` },
      upload: { value: upload, ariaLabel: `上传 ${upload}` },
      latency: { value: latency, ariaLabel: `请求延迟 ${latency}` },
    },
  }
}

export function presentPublicScoreAttachment(attachment: AuthorScoreAttachment, unit: SpeedUnit) {
  return {
    nodeLabel: attachment.nodeLabel,
    source: sourceLabels[attachment.source],
    ...formatScoreAttachmentReadings(attachment, unit),
  }
}
