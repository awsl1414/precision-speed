import type { IdentityCloseData, IdentityOpenData, IdentitySessionData } from '../../../shared/cloud/index.ts'

// 调用方须先以可信的宿主上下文核对应用、环境和来源。请求体字段不能填入此接口。
export interface TrustedIdentityContext {
  readonly appId: string
  readonly environmentId: string
  readonly openId: string | null
}

export interface IdentityActor extends IdentitySessionData {
  readonly userId: string
}

export type IdentityResult<Data, Code extends 'AUTH_REQUIRED' | 'FORBIDDEN' = 'AUTH_REQUIRED'>
  = | { ok: true, data: Data }
    | { ok: false, code: Code }

export interface IdentityPort {
  open: (context: TrustedIdentityContext) => Promise<IdentityResult<IdentityOpenData>>
  authenticate: (context: TrustedIdentityContext, sessionToken?: string) => Promise<IdentityResult<IdentityActor>>
  requireMaintainer: (context: TrustedIdentityContext, sessionToken?: string) => Promise<IdentityResult<IdentityActor, 'AUTH_REQUIRED' | 'FORBIDDEN'>>
  close: (context: TrustedIdentityContext, sessionToken?: string) => Promise<IdentityResult<IdentityCloseData>>
}

export interface IdentityUserRecord {
  readonly id: string
  readonly nickname: string
}

export interface IdentitySessionRecord {
  readonly tokenHash: string
  readonly userId: string
  readonly appId: string
  readonly environmentId: string
  readonly expiresAtMs: number
  readonly revokedAtMs: number | null
}

interface IdentityReader {
  getUser: (userId: string) => Promise<IdentityUserRecord | null>
  getSession: (tokenHash: string) => Promise<IdentitySessionRecord | null>
  isMaintainerEnabled: (userId: string) => Promise<boolean>
}

export interface IdentityTransaction extends IdentityReader {
  getNicknameOwner: (shortCode: string) => Promise<string | null>
  insertNicknameClaim: (shortCode: string, userId: string) => Promise<void>
  insertUser: (user: IdentityUserRecord) => Promise<void>
  insertSession: (session: IdentitySessionRecord) => Promise<void>
  revokeSession: (tokenHash: string, revokedAtMs: number) => Promise<void>
}

export interface IdentityStore extends IdentityReader {
  // 原子提交回调中的写入。并发冲突时重新执行整段回调，确保同一账号和同一短码各自只有一条记录。
  transaction: <Result>(work: (transaction: IdentityTransaction) => Promise<Result>) => Promise<Result>
}
