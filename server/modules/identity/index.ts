import type { IdentityCloseData, IdentityOpenData } from '../../../shared/cloud/index.ts'
import type { IdentityActor, IdentityPort, IdentityResult, IdentityStore, IdentityTransaction, TrustedIdentityContext } from './ports.ts'
import { Buffer } from 'node:buffer'
import { createHash, createHmac, createSecretKey, randomBytes } from 'node:crypto'

export type {
  IdentityActor,
  IdentityPort,
  IdentityResult,
  IdentitySessionRecord,
  IdentityStore,
  IdentityTransaction,
  IdentityUserRecord,
  TrustedIdentityContext,
} from './ports.ts'

const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000
const sessionTokenPattern = /^[0-9a-f]{64}$/
const maxAllocationAttempts = 8
const authRequired = Object.freeze({ ok: false, code: 'AUTH_REQUIRED' } as const)

export interface IdentityServiceOptions {
  store: IdentityStore
  identityHashKey: Uint8Array
  now?: () => number
  randomBytes?: (size: number) => Uint8Array
}

export function hashIdentitySessionToken(token: string): string {
  return createHash('sha256').update('precision.identity.session.v1\0').update(token).digest('hex')
}

export function createIdentityService({
  store,
  identityHashKey,
  now = Date.now,
  randomBytes: generateBytes = randomBytes,
}: IdentityServiceOptions): IdentityPort {
  if (identityHashKey.byteLength < 32) {
    throw new Error('身份摘要密钥至少需要 32 字节')
  }
  const key = createSecretKey(identityHashKey)

  function getUserId({ appId, openId }: TrustedIdentityContext): string | null {
    return openId
      ? createHmac('sha256', key).update(JSON.stringify(['precision.identity.user.v1', appId, openId])).digest('hex')
      : null
  }

  function randomHex(size: number): string {
    const bytes = generateBytes(size)
    if (bytes.byteLength !== size) {
      throw new Error('随机来源返回的字节数不符')
    }
    return Buffer.from(bytes).toString('hex')
  }

  async function allocateNicknameCode(transaction: IdentityTransaction): Promise<string> {
    for (let attempt = 0; attempt < maxAllocationAttempts; attempt++) {
      const shortCode = randomHex(3).toUpperCase()
      if (await transaction.getNicknameOwner(shortCode) === null) {
        return shortCode
      }
    }
    throw new Error('昵称短码分配失败')
  }

  async function allocateSessionToken(transaction: IdentityTransaction) {
    for (let attempt = 0; attempt < maxAllocationAttempts; attempt++) {
      const sessionToken = randomHex(32)
      const tokenHash = hashIdentitySessionToken(sessionToken)
      if (await transaction.getSession(tokenHash) === null) {
        return { sessionToken, tokenHash }
      }
    }
    throw new Error('会话凭证分配失败')
  }

  async function open(context: TrustedIdentityContext): Promise<IdentityResult<IdentityOpenData>> {
    const userId = getUserId(context)
    if (!userId) {
      return authRequired
    }

    return store.transaction(async (transaction) => {
      const user = await transaction.getUser(userId)
      const shortCode = user ? null : await allocateNicknameCode(transaction)
      const nickname = user?.nickname ?? `测速用户${shortCode}`
      const canModerate = await transaction.isMaintainerEnabled(userId)
      const { sessionToken, tokenHash } = await allocateSessionToken(transaction)
      const expiresAtMs = now() + sessionLifetimeMs

      if (shortCode !== null) {
        await transaction.insertNicknameClaim(shortCode, userId)
        await transaction.insertUser({ id: userId, nickname })
      }
      await transaction.insertSession({
        tokenHash,
        userId,
        appId: context.appId,
        environmentId: context.environmentId,
        expiresAtMs,
        revokedAtMs: null,
      })

      return { ok: true, data: { sessionToken, expiresAtMs, nickname, canModerate } }
    })
  }

  async function findBoundSession(
    reader: Pick<IdentityStore, 'getSession'>,
    context: TrustedIdentityContext,
    sessionToken?: string,
  ) {
    const userId = getUserId(context)
    if (!userId || !sessionToken || !sessionTokenPattern.test(sessionToken)) {
      return null
    }

    const session = await reader.getSession(hashIdentitySessionToken(sessionToken))
    if (!session || session.userId !== userId || session.appId !== context.appId || session.environmentId !== context.environmentId) {
      return null
    }
    return session
  }

  async function authenticate(context: TrustedIdentityContext, sessionToken?: string): Promise<IdentityResult<IdentityActor>> {
    const session = await findBoundSession(store, context, sessionToken)
    if (!session || session.revokedAtMs !== null || now() >= session.expiresAtMs) {
      return authRequired
    }

    const user = await store.getUser(session.userId)
    if (!user) {
      return authRequired
    }
    const canModerate = await store.isMaintainerEnabled(user.id)
    return {
      ok: true,
      data: { userId: user.id, nickname: user.nickname, expiresAtMs: session.expiresAtMs, canModerate },
    }
  }

  async function requireMaintainer(context: TrustedIdentityContext, sessionToken?: string): ReturnType<IdentityPort['requireMaintainer']> {
    const result = await authenticate(context, sessionToken)
    if (result.ok && !result.data.canModerate) {
      return { ok: false, code: 'FORBIDDEN' }
    }
    return result
  }

  async function close(context: TrustedIdentityContext, sessionToken?: string): Promise<IdentityResult<IdentityCloseData>> {
    return store.transaction(async (transaction) => {
      const session = await findBoundSession(transaction, context, sessionToken)
      if (!session) {
        return authRequired
      }
      if (session.revokedAtMs === null) {
        const revokedAtMs = now()
        if (revokedAtMs >= session.expiresAtMs) {
          return authRequired
        }
        await transaction.revokeSession(session.tokenHash, revokedAtMs)
      }
      return { ok: true, data: { closed: true } }
    })
  }

  return { open, authenticate, requireMaintainer, close }
}
