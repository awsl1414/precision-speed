import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createCommunityAuthorClient } from './client.ts'
import { createAuthorDrafts } from './draft.ts'

export const communityAuthor = createCommunityAuthorClient(cloudRuntime)
export const authorDrafts = createAuthorDrafts()
