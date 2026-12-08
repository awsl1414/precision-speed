import type { ImageTile } from './read.ts'
import { onUnload, shallowRef } from 'wevu'
import { createWechatCommunityImageReader } from '../../platform/wechat/community-image-read.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { createCommunityImageGroup } from './read.ts'

/**
 * 取图只有一条路：先向 Hub 申请图票，再带 `Authorization: Bearer <图票>` 取字节。
 * 没有可信装配时 reader 保持关闭（下载直接失败），不回落旧云媒体或不存在的图。
 */
const media = hubCommunityRuntime?.media
const identity = hubCommunityRuntime?.identity

const imageReader = createWechatCommunityImageReader(
  media ? { target: media.target, send: media.send, createActionKey: media.createActionKey } : {},
  undefined,
  () => {
    // 图票绑定当前会话代次：换号、退出或过期后旧票据不能再取新字节。
    const session = identity?.currentSession()
    return !!session && session.status === 'valid'
  },
)

export function useCommunityImageGroup() {
  const tiles = shallowRef<readonly ImageTile[]>([])
  const group = createCommunityImageGroup(imageReader, value => tiles.value = value)
  onUnload(group.leave)
  return { tiles, ...group }
}
