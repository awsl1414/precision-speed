import type { WechatBusinessCloud } from '../cloudbase.ts'
import type { BusinessHandlerWithCommunity } from '../index.ts'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import wx from 'wx-server-sdk'
import { createCloudbaseBusinessHandler } from '../cloudbase.ts'

let handler: BusinessHandlerWithCommunity | undefined

export async function main(event: unknown): ReturnType<BusinessHandlerWithCommunity> {
  try {
    // SDK 的 init 和 database 参数类型缺少动态环境 Symbol 和 throwOnNotFound，部署包锁定对应的运行时接口。
    handler ??= createCloudbaseBusinessHandler(wx as unknown as WechatBusinessCloud, process.env)
  }
  catch {
    return { ok: false, error: { code: 'UNAVAILABLE', retryable: true }, requestId: randomUUID(), serverTimeMs: Date.now() }
  }
  return handler(event)
}
