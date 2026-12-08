import { CommunityReadError } from '../community/index.ts'

/**
 * 作者读取的失败文案。Hub 作者读取失败只会以 `CommunityReadError` 出现：
 * `AUTH_REQUIRED`/`FORBIDDEN` 是账号与权限问题，`NOT_FOUND` 是帖子已不可见，
 * `UNAVAILABLE` 是端口闭锁。页面据此区分「换账号」与「稍后重试」，不推断后端来源。
 */
export function describeAuthorReadError(error: unknown): string {
  if (error instanceof CommunityReadError) {
    if (error.code === 'AUTH_REQUIRED' || error.code === 'FORBIDDEN') {
      return '请使用原微信账号重新登录。'
    }
    if (error.code === 'NOT_FOUND') {
      return '帖子已删除或当前账号无法查看。'
    }
    if (error.code === 'UNAVAILABLE') {
      return '作者服务暂不可用，请稍后重试。'
    }
  }
  return '暂时无法确认帖子状态，请稍后重试。'
}
