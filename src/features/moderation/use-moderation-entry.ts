import { onUnload, ref } from 'wevu'
import { bindModerationEntry } from './entry.ts'
import { moderationSources } from './sources.ts'

/**
 * 页面用的入口可见性。身份实例取自 `moderationSources`，与举报页共用同一份
 * 后端选择（Hub 或旧云），页面不自行判断走哪个后端。
 */
export function useModerationEntry() {
  const visible = ref(false)
  const unbind = bindModerationEntry(moderationSources.identity, value => visible.value = value)

  // 冷启动时旧云身份尚未读过会话，此时 `currentSession()` 还是游客；本页不刷新就永远
  // 看不到入口。Hub 身份的 `refreshSession` 只返回当前投影、不发请求，所以两种后端
  // 都只会在这里多读一次或零开销。
  void moderationSources.identity.refreshSession()

  onUnload(unbind)

  return visible
}
