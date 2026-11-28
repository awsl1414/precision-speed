import type { CloudbaseImageReadDatabase } from './cloudbase-image-reads.ts'
import type { CloudbaseInboxDatabase } from './cloudbase-inbox.ts'
import type { CommunityImageOptions } from './image.ts'
import { createServer } from 'node:http'
import { createCommunityMedia } from '../../../modules/community-media/index.ts'
import { createCosImageReader } from '../media-cos/reads.ts'
import { createCloudbaseImageReadStore, readOnly } from './cloudbase-image-reads.ts'
import { createCloudbaseMediaReviewInbox } from './cloudbase-inbox.ts'
import { communityImagePath, createCommunityImageHandler } from './image.ts'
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
  init: (config: CloudbaseMediaConfig) => { database: () => CloudbaseInboxDatabase & CloudbaseImageReadDatabase }
}

function requireSetting(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]
  if (!value || /\s/.test(value)) {
    throw new Error(`缺少有效的 ${name} 配置`)
  }
  return value
}

function configureImageReads(
  database: CloudbaseImageReadDatabase,
  { env, secretId, secretKey }: CloudbaseMediaConfig,
  appId: string,
  { COS_BUCKET: bucket, COS_REGION: region, MEDIA_ORIGIN: origin }: NodeJS.ProcessEnv,
): CommunityImageOptions | undefined {
  if (!bucket || !region || !origin || !/^https:\/\/[^/?#@\\\s]+\/?$/.test(origin)) {
    return undefined
  }
  try {
    const { authorizeImageRead } = createCommunityMedia({
      store: createCloudbaseImageReadStore(database, { appId, environmentId: env }),
      storage: { signPost: readOnly, head: readOnly, copyIfMatch: readOnly, deleteObject: readOnly },
      bucket,
      downloadBaseUrl: new URL(communityImagePath, origin).href,
      uploadSafetyMs: 0,
      objectLeaseMs: 1,
    })
    const reader = createCosImageReader({ bucket, region, credentials: () => ({ secretId, secretKey }), requestTimeoutMs: 5000 })
    return { authorizeImageRead, ...reader }
  }
  catch {
    return undefined
  }
}

export function createMediaHttpServer(cloudbase: CloudbaseMediaSdk, environment: NodeJS.ProcessEnv) {
  const appId = requireSetting(environment, 'WX_APPID')
  const token = requireSetting(environment, 'WX_CALLBACK_TOKEN')
  const encodingAESKey = requireSetting(environment, 'WX_CALLBACK_AES_KEY')
  const env = requireSetting(environment, 'CLOUDBASE_ENV')
  const secretId = requireSetting(environment, 'MEDIA_HTTP_SECRET_ID')
  const secretKey = requireSetting(environment, 'MEDIA_HTTP_SECRET_KEY')
  const config: CloudbaseMediaConfig = { env, secretId, secretKey, timeout: 1500, debug: false, throw: true }
  const database = cloudbase.init(config).database()

  const callback = createWechatMediaCallbackHandler({
    appId,
    token,
    encodingAESKey,
    inbox: createCloudbaseMediaReviewInbox(database),
    now: Date.now,
  })
  const image = createCommunityImageHandler(configureImageReads(database, config, appId, environment))
  return createServer({ headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => {
    if (/^\/wechat\/message(?:[?#]|$)/.test(req.url ?? '')) {
      return callback(req, res)
    }
    return image(req, res)
  })
}
