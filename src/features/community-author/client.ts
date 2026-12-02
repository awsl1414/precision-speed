import type { CommunityAuthorDataByOperation, CommunityAuthorInputByOperation, CommunityAuthorOperation } from '../../../shared/cloud/community-author.ts'
import type { CloudFailureV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { CommunityReadError, hasFields } from '../community/index.ts'
import { serviceUnavailable } from '../service-availability/copy.ts'
import { isAuthorDetail, isAuthorDraftPost, isAuthorPage } from './contracts.ts'

type Runtime = ReturnType<typeof createWechatCloudRuntime>

export class AuthorServiceUnavailable extends Error {}

function isDisabled(error: CloudFailureV1['error']): boolean {
  return error.code === 'UNSUPPORTED_VERSION' || (error.code === 'BAD_REQUEST'
    && error.issues?.some(issue => issue.field === 'op' && issue.reason === 'unsupported_operation') === true)
}

/**
 * `AuthorServiceUnavailable` 是旧云拒绝作者操作（未实现或版本不支持），`not-configured` 是整条云后端
 * 没配置：两种都意味着当前构建取不到作者数据，属部署事实。不能说成「功能未开放」——那是产品策略，
 * 这里既没有产品开关，也没有待上线计划。
 */
export function describeAuthorReadError(error: unknown): string {
  if (error instanceof AuthorServiceUnavailable || (error instanceof WechatCloudError && error.reason === 'not-configured')) {
    return serviceUnavailable('作者')
  }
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

export function createCommunityAuthorClient({ call, identity }: Runtime) {
  async function read<Op extends CommunityAuthorOperation>(
    op: Op,
    input: CommunityAuthorInputByOperation[Op],
    sessionToken: string,
    validate: (value: unknown) => value is CommunityAuthorDataByOperation[Op],
  ): Promise<CommunityAuthorDataByOperation[Op]> {
    if (!sessionToken || identity.currentCredential()?.sessionToken !== sessionToken) {
      throw new CommunityReadError('AUTH_REQUIRED')
    }
    const response = await call({ v: 1, op, input, sessionToken }, validate)
    if (identity.currentCredential()?.sessionToken !== sessionToken) {
      throw new CommunityReadError('AUTH_REQUIRED')
    }
    if (!response.ok) {
      if (response.error.code === 'AUTH_REQUIRED') {
        identity.invalidateSession(sessionToken)
      }
      if (isDisabled(response.error)) {
        throw new AuthorServiceUnavailable()
      }
      throw new CommunityReadError(response.error.code)
    }
    return response.data
  }

  return {
    mine({ cursor, limit }: CommunityAuthorInputByOperation['community.mine'], token: string) {
      const input = { ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) }
      return read('community.mine', input, token, (value): value is CommunityAuthorDataByOperation['community.mine'] =>
        isAuthorPage(value, limit ?? 20) && (cursor === undefined || value.nextCursor !== cursor))
    },
    myPost(postId: string, token: string) {
      return read('community.myPost', { postId }, token, (value): value is CommunityAuthorDataByOperation['community.myPost'] =>
        isAuthorDetail(value) && value.postId === postId)
    },
    draftStatus(draftId: string, token: string) {
      return read('community.draftStatus', { draftId }, token, (value): value is CommunityAuthorDataByOperation['community.draftStatus'] =>
        hasFields(value, ['post']) && (value.post === null || isAuthorDraftPost(value.post)))
    },
  }
}
