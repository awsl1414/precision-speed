import type { CloudbaseInboxDatabase } from './cloudbase-inbox.ts'
import { createServer } from 'node:http'
import { createCloudbaseMediaReviewInbox } from './cloudbase-inbox.ts'
import { createWechatMediaCallbackHandler } from './index.ts'

interface CloudbaseMediaConfig {
  env: string
  secretId: string
  secretKey: string
  timeout: number
  debug: false
  throw: true
}

export interface CloudbaseMediaSdk {
  init: (config: CloudbaseMediaConfig) => { database: () => CloudbaseInboxDatabase }
}

function requireSetting(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]
  if (!value || /\s/.test(value)) {
    throw new Error(`缺少有效的 ${name} 配置`)
  }
  return value
}

export function createMediaHttpServer(cloudbase: CloudbaseMediaSdk, environment: NodeJS.ProcessEnv) {
  const appId = requireSetting(environment, 'WX_APPID')
  const token = requireSetting(environment, 'WX_CALLBACK_TOKEN')
  const encodingAESKey = requireSetting(environment, 'WX_CALLBACK_AES_KEY')
  const env = requireSetting(environment, 'CLOUDBASE_ENV')
  const secretId = requireSetting(environment, 'MEDIA_HTTP_SECRET_ID')
  const secretKey = requireSetting(environment, 'MEDIA_HTTP_SECRET_KEY')
  const database = cloudbase.init({ env, secretId, secretKey, timeout: 1500, debug: false, throw: true }).database()

  const callback = createWechatMediaCallbackHandler({
    appId,
    token,
    encodingAESKey,
    inbox: createCloudbaseMediaReviewInbox(database),
    now: Date.now,
  })
  return createServer({ headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 }, callback)
}
