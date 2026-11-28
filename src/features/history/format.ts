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

export function formatHistoryTime(timestamp: number, separator = ' '): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const datePrefix = year === new Date().getFullYear() ? '' : `${year} 年 `
  return `${datePrefix}${date.getMonth() + 1} 月 ${date.getDate()} 日${separator}${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
}

export function formatHistoryMetrics(record: SpeedHistoryRecord, unit: SpeedUnit) {
  const download = formatSpeed(record.downloadMbps, unit)
  const upload = formatSpeed(record.uploadMbps, unit)
  const latency = formatLatency(record.latencyMs)
  return {
    download: { value: download, ariaLabel: `下载 ${download}` },
    upload: { value: upload, ariaLabel: `上传 ${upload}` },
    latency: { value: latency, ariaLabel: `请求延迟 ${latency}` },
  }
}
