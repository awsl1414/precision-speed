import type { AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import { historyNetworkLabels } from '../history/format.ts'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'

type ScoreReadings = Pick<AuthorScoreAttachment, 'downloadBps' | 'uploadBps' | 'latencyMs' | 'networkType'>

const sourceLabels: Record<AuthorScoreAttachment['source'], string> = { userShared: '用户分享' }

/** 来源名与帖子详情共用一份，避免「用户分享」在多处各写一遍后漂移。 */
export const scoreAttachmentSourceLabel = sourceLabels.userShared

/**
 * 帖子附件当前不可随帖发布时的说明。
 *
 * Hub 携带 `scoreReport`（或 `imageIds`）一律回 422 `not_implemented`（T36 §4）；旧云也只在
 * 部署开启对应能力时接受这两个字段，否则同样以 `unsupported` 拒绝。文案写在附件说明旁边，
 * 由装配层决定是否给出，页面只管展示一个「当前不可用」事实。
 *
 * D-10 要求功能区保持一体、不隐藏，所以在选择器里、选中后和确认发布前都如实说明，
 * 不让用户把草稿写完、点下发布才被拒。
 */
export const scoreAttachmentUnpublishedNotice = '随帖附带测速记录的能力尚未实现，现在发布会被拒绝。请先移除测速记录。'

// 免责句在排行、帖子详情与发帖预览共用一份（T29 C6）：对外展示他人设备读数时必须
// 说明来源与验证程度，分开维护会让同一条口径在一处更新后另一处继续误导用户。
// D-06 只约束榜单不暴露节点，这里不涉及节点信息。
export const scoreAttachmentReadingsNote = '延迟为请求延迟。用户分享的设备读数，未经测速服务独立验证。'

/**
 * 「附带成绩」标识统一成「来源 · 节点 · 网络」（T29 C5，取 §60 的信息最全版）。
 * 来源先说明这是谁的数据，节点与网络再说清跑在什么条件下；缺哪项就跳过哪项，
 * 不留下孤立的「 · 」分隔符。
 */
export function formatScoreAttachmentByline(input: { readonly source?: string, readonly nodeLabel: string, readonly network: string }): string {
  return [input.source, input.nodeLabel, input.network].filter(Boolean).join(' · ')
}

export function formatScoreAttachmentReadings(readings: ScoreReadings, unit: SpeedUnit) {
  const download = formatSpeed(readings.downloadBps / 1_000_000, unit)
  const upload = formatSpeed(readings.uploadBps / 1_000_000, unit)
  const latency = formatLatency(readings.latencyMs)
  return {
    network: historyNetworkLabels[readings.networkType],
    metrics: {
      download: { value: download, ariaLabel: `下载 ${download}` },
      upload: { value: upload, ariaLabel: `上传 ${upload}` },
      latency: { value: latency, ariaLabel: `延迟 ${latency}` },
    },
  }
}

export function presentPublicScoreAttachment(attachment: AuthorScoreAttachment, unit: SpeedUnit) {
  const source = sourceLabels[attachment.source]
  const readings = formatScoreAttachmentReadings(attachment, unit)
  return {
    nodeLabel: attachment.nodeLabel,
    source,
    byline: formatScoreAttachmentByline({ source, nodeLabel: attachment.nodeLabel, network: readings.network }),
    ...readings,
  }
}
