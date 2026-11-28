import type { ImageTile } from './read.ts'
import { onUnload, shallowRef } from 'wevu'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { createWechatCommunityImageReader } from '../../platform/wechat/community-image-read.ts'
import { createCommunityImageGroup } from './read.ts'

const { call, identity } = cloudRuntime
const imageReader = createWechatCommunityImageReader({
  origin: import.meta.env?.VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN,
  call,
  invalidateSession: identity.invalidateSession,
  hasSession(token, report) {
    const session = identity.currentSession()
    return session.status === 'valid' && (!report || session.identity.canModerate)
      && identity.currentCredential()?.sessionToken === token
  },
})

export function useCommunityImageGroup() {
  const tiles = shallowRef<readonly ImageTile[]>([])
  const group = createCommunityImageGroup(imageReader, value => tiles.value = value)
  onUnload(group.leave)
  return { tiles, ...group }
}
