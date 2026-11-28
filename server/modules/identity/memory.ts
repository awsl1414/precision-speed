import type { IdentitySessionRecord, IdentityStore, IdentityTransaction, IdentityUserRecord } from './ports.ts'

export interface MemoryIdentityStore extends IdentityStore {
  setMaintainerEnabled: (userId: string, enabled: boolean) => void
}

export function createMemoryIdentityStore(): MemoryIdentityStore {
  let records = {
    users: new Map<string, IdentityUserRecord>(),
    nicknames: new Map<string, string>(),
    sessions: new Map<string, IdentitySessionRecord>(),
  }
  const maintainers = new Set<string>()
  let tail = Promise.resolve()

  const isMaintainerEnabled = async (userId: string) => maintainers.has(userId)

  function transaction<Result>(work: (transaction: IdentityTransaction) => Promise<Result>): Promise<Result> {
    const result = tail.then(async () => {
      const users = new Map(records.users)
      const nicknames = new Map(records.nicknames)
      const sessions = new Map(records.sessions)

      const value = await work({
        getUser: async userId => users.get(userId) ?? null,
        getNicknameOwner: async shortCode => nicknames.get(shortCode) ?? null,
        getSession: async tokenHash => sessions.get(tokenHash) ?? null,
        isMaintainerEnabled,
        async insertNicknameClaim(shortCode, userId) {
          if (nicknames.has(shortCode)) {
            throw new Error('昵称短码已占用')
          }
          nicknames.set(shortCode, userId)
        },
        async insertUser(user) {
          if (users.has(user.id)) {
            throw new Error('用户已存在')
          }
          users.set(user.id, Object.freeze({ ...user }))
        },
        async insertSession(session) {
          if (sessions.has(session.tokenHash)) {
            throw new Error('会话已存在')
          }
          sessions.set(session.tokenHash, Object.freeze({ ...session }))
        },
        async revokeSession(tokenHash, revokedAtMs) {
          const session = sessions.get(tokenHash)
          if (!session) {
            throw new Error('会话不存在')
          }
          sessions.set(tokenHash, Object.freeze({ ...session, revokedAtMs }))
        },
      })

      records = { users, nicknames, sessions }
      return value
    })
    tail = result.then(() => {}, () => {})
    return result
  }

  return {
    getUser: async userId => records.users.get(userId) ?? null,
    getSession: async tokenHash => records.sessions.get(tokenHash) ?? null,
    isMaintainerEnabled,
    transaction,
    setMaintainerEnabled(userId, enabled) {
      if (enabled) {
        maintainers.add(userId)
      }
      else {
        maintainers.delete(userId)
      }
    },
  }
}
