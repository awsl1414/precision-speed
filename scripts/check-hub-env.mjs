#!/usr/bin/env node
import process from 'node:process'

/**
 * Web 预览的 Hub 配置前置校验。
 *
 * 小程序构建走微信开发者工具，缺配置时页面闭锁、问题可见；Web 预览没有这层宿主提示，
 * 缺配置只会静默闭锁，看起来像功能坏了。所以预览前先明确报错。
 *
 * 只校验 `VITE_PRECISION_SPEED_HUB_TRUSTED=1` 时必需的那组值：门控没开时不强制，
 * 与运行时 `hub-trusted.ts` 的语义一致（门控关 = 明确的闭锁构建，不是配置错误）。
 */
const REQUIRED_WHEN_TRUSTED = [
  'VITE_PRECISION_SPEED_HUB_ORIGIN',
  'VITE_PRECISION_SPEED_HUB_APP',
  'VITE_PRECISION_SPEED_HUB_ENVIRONMENT',
  'VITE_PRECISION_SPEED_HUB_APP_ID',
]

const trusted = process.env.VITE_PRECISION_SPEED_HUB_TRUSTED === '1'
if (!trusted) {
  process.exit(0)
}

const missing = REQUIRED_WHEN_TRUSTED.filter((key) => {
  const value = process.env[key]
  return typeof value !== 'string' || !value.trim()
})

if (missing.length > 0) {
  console.error('Web 预览缺少 Hub 配置：')
  for (const key of missing) {
    console.error(`  - ${key}`)
  }
  console.error('')
  console.error('复制 .env.example 为 .env.local 并填写，或去掉 VITE_PRECISION_SPEED_HUB_TRUSTED。')
  console.error('门控关闭是明确的闭锁构建；门控打开就必须配齐，两者不能混。')
  process.exit(1)
}
