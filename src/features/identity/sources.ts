import type { IdentitySurface } from './contracts.ts'
import { hubCommunityRuntime } from '../../platform/wechat/hub-runtime.ts'
import { closedIdentity } from './closed.ts'

/**
 * 页面可直接使用的身份面。后端只有 Hub，且全站只有一份身份实例：社区、举报与
 * 结果区「公开成绩」共用它，因此三处看到的是同一份会话与同一个登录提示。
 *
 * 门控关闭或装配失败时给闭锁身份（不读凭据、不发请求、`ensureSession` 一律
 * `UNAVAILABLE`），页面按既有失败文案呈现，不另造一套“未配置”分支。
 */
export const identitySurface: IdentitySurface = hubCommunityRuntime?.identity ?? closedIdentity
