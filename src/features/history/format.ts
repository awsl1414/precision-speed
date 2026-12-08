import type { SpeedTestNetworkType } from '../speed-test/index.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import type { SpeedHistoryRecord } from './index.ts'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'

export const historyNetworkLabels: Record<SpeedTestNetworkType, string> = {
  'wifi': 'Wi-Fi',
  '2g': '2G',
  '3g': '3G',
  '4g': '4G',
  '5g': '5G',
  'unknown': '未知',
}

function twoDigits(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

// 日期与时间是同一个字段，内部不用分隔符；只在后面接网络、附加字段时才用「 · 」
// （T29 T1：统一为「11 月 28 日 17:56 · Wi-Fi」）。
export function formatHistoryTime(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const datePrefix = year === new Date().getFullYear() ? '' : `${year} 年 `
  return `${datePrefix}${date.getMonth() + 1} 月 ${date.getDate()} 日 ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
}

// 上榜状态只用于展示；资格、动作与截止判断都在成绩行权模块，不从这里推断。
export const publicationStateLabels: Record<'notPublished' | 'published' | 'withdrawn' | 'expired', string> = {
  notPublished: '未上榜',
  published: '已上榜',
  withdrawn: '已撤回',
  expired: '已过期',
}

// Hub 私存以原始 bit/s 上报；展示时只在这里换单位，不参与任何资格或版本判断。
export function formatOwnResultMetrics(summary: { readonly downloadBps: number, readonly uploadBps: number, readonly latencyMs: number }, unit: SpeedUnit) {
  const download = formatSpeed(summary.downloadBps / 1_000_000, unit)
  const upload = formatSpeed(summary.uploadBps / 1_000_000, unit)
  const latency = formatLatency(summary.latencyMs)
  return {
    download: { value: download, ariaLabel: `下载 ${download}` },
    upload: { value: upload, ariaLabel: `上传 ${upload}` },
    latency: { value: latency, ariaLabel: `延迟 ${latency}` },
  }
}

export function formatHistoryMetrics(record: SpeedHistoryRecord, unit: SpeedUnit) {
  const download = formatSpeed(record.downloadMbps, unit)
  const upload = formatSpeed(record.uploadMbps, unit)
  const latency = formatLatency(record.latencyMs)
  return {
    download: { value: download, ariaLabel: `下载 ${download}` },
    upload: { value: upload, ariaLabel: `上传 ${upload}` },
    latency: { value: latency, ariaLabel: `延迟 ${latency}` },
  }
}
