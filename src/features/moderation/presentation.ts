import type { ReportItem, ReportReason } from '../../../shared/cloud/moderation.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { serviceUnavailable } from '../service-availability/copy.ts'
import { ModerationError } from './client.ts'

export const reportReasons = [
  { value: 'spam', label: '广告' },
  { value: 'personalInfo', label: '暴露个人信息' },
  { value: 'inappropriate', label: '不当内容' },
  { value: 'other', label: '其他' },
] as const satisfies readonly { value: ReportReason, label: string }[]

export function reportReasonLabel(reason: ReportReason) {
  return reportReasons.find(option => option.value === reason)?.label ?? '其他'
}

export function reportStatusLabel(item: ReportItem) {
  if (item.state === 'pending') {
    return '待处理'
  }
  return item.outcome === 'takenDown' ? '已下架' : '内容已移除'
}

export function describeModerationError(error: unknown, fallback: string): string {
  if (error instanceof WechatCloudError && error.reason === 'not-configured') {
    return serviceUnavailable('举报')
  }
  if (error instanceof ModerationError) {
    if (error.code === 'RATE_LIMITED') {
      return '操作过于频繁，请稍后重试。'
    }
    if (error.code === 'UNSUPPORTED_VERSION' || error.code === 'BAD_REQUEST') {
      return '请更新小程序后重试。'
    }
  }
  return fallback
}
