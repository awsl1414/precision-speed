import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createCommunityClient } from './index.ts'
import { createCommunityWriter } from './write.ts'

export const community = createCommunityClient(cloudRuntime.call)
export const createCommunityConfirmation = createCommunityWriter(cloudRuntime.identity, cloudRuntime.call)
