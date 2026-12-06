import type { EnsureSessionResult, IdentitySurface } from './contracts.ts'
import { authFailureMessage } from './copy.ts'

export type PublicScoreEntryOutcome
  = | { readonly status: 'open', readonly resultId: string }
    | { readonly status: 'needs-save' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'busy' }
    | { readonly status: 'failed', readonly message: string }

/**
 * 结果区「公开成绩」入口的取舍。
 *
 * 入口在结果成功时常驻（规格要求），因此点击时必须自己补齐两件事：
 *
 * 1. 未登录先登录。用户不知道这项能力需要账号，把入口藏起来只会让功能消失；
 *    登录复用身份面既有的 `ensureSession('publish-score')`，不新造登录流程。
 * 2. 登录后仍无保存回执时返回 `needs-save`，由页面给引导。公开预览的目标是 Hub 私存成绩，
 *    只有记录上真的带着保存回执的 `resultId` 才能进预览，不能拿本机轮次键顶替。
 *
 * 取消/失败/占用一律原样返回：调用方保持结果区不动，本轮读数不丢。
 */
export async function openPublicScoreEntry(
  identity: Pick<IdentitySurface, 'currentCredential' | 'ensureSession'>,
  resultId: string | undefined,
): Promise<PublicScoreEntryOutcome> {
  if (!identity.currentCredential()) {
    const access: EnsureSessionResult = await identity.ensureSession('publish-score')
    if (access.status === 'failed') {
      return { status: 'failed', message: authFailureMessage(access.error) }
    }
    if (access.status === 'busy') {
      return { status: 'busy' }
    }
    if (access.status !== 'ready' && access.status !== 'confirm-again') {
      return { status: 'cancelled' }
    }
  }
  return resultId ? { status: 'open', resultId } : { status: 'needs-save' }
}
