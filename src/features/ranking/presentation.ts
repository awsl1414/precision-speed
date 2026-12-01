import type { SpeedTestComparisonFeedback } from '../speed-test/ui/result-feedback.ts'
import type { SpeedUnit } from '../speed-units/index.ts'
import type { RankingComparisonState } from './index.ts'
import { formatHistoryTime } from '../history/format.ts'
import { formatLatency, formatSpeed } from '../speed-units/index.ts'

export function formatRankingClock(timestamp: number): string {
  const date = new Date(timestamp)
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':')
}

export function formatRankingTime(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  const today = new Date(now)
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const clock = formatRankingClock(timestamp)
  if (date.toDateString() === today.toDateString()) {
    return `今天 ${clock}`
  }
  if (date.toDateString() === yesterday.toDateString()) {
    return `昨天 ${clock}`
  }
  const year = date.getFullYear() === today.getFullYear() ? '' : `${date.getFullYear()} 年 `
  return `${year}${date.getMonth() + 1} 月 ${date.getDate()} 日 ${clock}`
}

export function formatRankingQueryTime(timestamp: number): string {
  return new Date(timestamp).toDateString() === new Date().toDateString()
    ? formatRankingClock(timestamp)
    : formatHistoryTime(timestamp)
}

export function formatRankingMetrics(item: { downloadBps: number, uploadBps: number, latencyMs: number }, unit: SpeedUnit) {
  const download = formatSpeed(item.downloadBps / 1_000_000, unit)
  const upload = formatSpeed(item.uploadBps / 1_000_000, unit)
  const latency = formatLatency(item.latencyMs)
  return {
    download: { value: download, ariaLabel: `下载 ${download}` },
    upload: { value: upload, ariaLabel: `上传 ${upload}` },
    latency: { value: latency, ariaLabel: `请求延迟 ${latency}` },
  }
}

export function toResultComparison(state: RankingComparisonState, roundId: string): SpeedTestComparisonFeedback | undefined {
  if (!('record' in state) || state.record.id !== roundId) {
    return undefined
  }
  switch (state.status) {
    case 'loading':
      return { status: 'loading' }
    case 'failed':
      return { status: 'failed', canRetry: true }
    case 'insufficient':
      return { status: 'insufficient', sampleCount: state.data.sampleCount, queriedAt: state.data.asOfMs }
    case 'ready': {
      const { downloadPercentile, uploadPercentile } = state.data
      if (downloadPercentile === null || uploadPercentile === null) {
        return undefined
      }
      return {
        status: 'ready',
        downloadPercentile,
        uploadPercentile,
        sampleCount: state.data.sampleCount,
        queriedAt: state.data.asOfMs,
      }
    }
  }
}
