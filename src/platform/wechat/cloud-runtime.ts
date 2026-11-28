import type { WechatCloudHost } from './cloud.ts'
import { createIdentityClient } from '../../features/identity/index.ts'
import { createWechatCloud } from './cloud.ts'

export function createWechatCloudRuntime(env?: string, host?: WechatCloudHost) {
  const environment = env?.trim()
  const cloud = createWechatCloud({ enabled: !!environment, env: environment }, host)
  return { call: cloud.call, identity: createIdentityClient(cloud) }
}

export const cloudRuntime = createWechatCloudRuntime(import.meta.env?.VITE_PRECISION_CLOUD_ENV)
