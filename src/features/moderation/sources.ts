import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import type { ModerationPort } from './client.ts'
import { hubModerationRuntime } from '../../platform/wechat/hub-runtime.ts'
import { closedIdentity } from '../identity/closed.ts'
import { ModerationError } from './client.ts'

/**
 * 举报与维护页的数据来源。后端只有 Hub：门控装配成功时走举报端口，
 * 未装配时给闭锁端口（四个操作都以 `UNAVAILABLE` 失败、写动作键为 `undefined`）。
 * 不存在「请求失败再换后端」的分支，也没有第二条后端路径。
 *
 * 维护三路径（列表、详情、下架）在 Hub 侧按维护角色表 403，前端不预判权限：
 * 页面只把服务端结论投影成 `forbidden` 状态。
 */
export interface ModerationSources {
  readonly identity: IdentitySurface
  readonly client: ModerationPort
  /**
   * 写动作键。Hub 要求幂等键来自宿主安全随机源，池空时返回 `undefined`，
   * 调用方必须据此拒绝这次写入，不能退回伪随机。
   */
  readonly newMutation: () => CloudMutationV1 | undefined
}

function hubMutation(createActionKey: () => string | undefined): CloudMutationV1 | undefined {
  const key = createActionKey()
  return key ? { requestId: key, startedAtMs: Date.now() } : undefined
}

const closedClient: ModerationPort = {
  submit: () => Promise.reject(new ModerationError({ code: 'UNAVAILABLE', retryable: true })),
  list: () => Promise.reject(new ModerationError({ code: 'UNAVAILABLE', retryable: true })),
  detail: () => Promise.reject(new ModerationError({ code: 'UNAVAILABLE', retryable: true })),
  takeDown: () => Promise.reject(new ModerationError({ code: 'UNAVAILABLE', retryable: true })),
}

export function createModerationSources(runtime: typeof hubModerationRuntime): ModerationSources {
  if (!runtime) {
    return {
      identity: closedIdentity,
      client: closedClient,
      // 无安全随机源时不发写入：调用方据 `undefined` 拒绝本次操作。
      newMutation: () => undefined,
    }
  }
  const { client, identity, createActionKey } = runtime
  return {
    identity,
    client,
    newMutation: () => hubMutation(createActionKey),
  }
}

export const moderationSources = createModerationSources(hubModerationRuntime)
