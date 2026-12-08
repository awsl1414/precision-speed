import { onUnload, ref } from 'wevu'
import { bindModerationEntry } from './entry.ts'
import { moderationSources } from './sources.ts'

/**
 * 页面用的入口可见性。身份实例取自 `moderationSources`，与举报页共用同一份
 * Hub 装配（未装配时为闭锁身份），页面不自行判断后端。
 */
export function useModerationEntry() {
  const visible = ref(false)
  const unbind = bindModerationEntry(moderationSources.identity, value => visible.value = value)

  // 本页可能先于社区页打开，此时还没人订阅过身份；不在这里读一次就看不到入口。
  // Hub 身份的 `refreshSession` 只返回当前投影、不发请求，因此这次调用零开销。
  void moderationSources.identity.refreshSession()

  onUnload(unbind)

  return visible
}
