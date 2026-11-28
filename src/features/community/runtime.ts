import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createCommunityClient } from './index.ts'

export const community = createCommunityClient(cloudRuntime.call)
