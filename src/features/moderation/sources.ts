import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import type { ModerationPort } from './client.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { hubModerationRuntime } from '../../platform/wechat/hub-runtime.ts'
import { createModerationClient } from './client.ts'
import { createModerationMutation } from './mutation.ts'
/**
 * 举报与维护页的数据来源选择。门控开启时走 Hub 举报端口，关闭时保持原 cloudRuntime，
 * 与社区读写同一套选择方式；不存在“请求失败再换后端”的分支。
 *
 * 维护三路径（列表、详情、下架）在 Hub 侧按维护角色表 403，前端不预判权限：
 * 页面只把服务端结论投影成 `forbidden` 状态。
 */
export interface ModerationSources {
  readonly identity: IdentitySurface
  readonly client: ModerationPort
  /** 为 true 时举报与维护只经 Hub 端口。 */
  readonly hub: boolean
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

export function createModerationSources(runtime: typeof hubModerationRuntime): ModerationSources {
  if (!runtime) {
    return {
      identity: cloudRuntime.identity,
      client: createModerationClient(cloudRuntime.call),
      hub: false,
      newMutation: createModerationMutation,
    }
  }
  const { client, identity, createActionKey } = runtime
  return {
    identity,
    client,
    hub: true,
    newMutation: () => hubMutation(createActionKey),
  }
}

export const moderationSources = createModerationSources(hubModerationRuntime)
