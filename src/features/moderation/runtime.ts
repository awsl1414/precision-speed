import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createModerationClient } from './client.ts'

export const moderation = createModerationClient(cloudRuntime.call)
