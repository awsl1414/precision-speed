import type { IdentitySessionRecord, IdentityStore, IdentityTransaction } from '../../../modules/identity/index.ts'
import type { BusinessHandler } from './index.ts'
import { Buffer } from 'node:buffer'
import { setTimeout } from 'node:timers/promises'
import { createIdentityService } from '../../../modules/identity/index.ts'
import { createBusinessHandler } from './index.ts'

type IdentityCollection = 'users' | 'nickname_claims' | 'sessions' | 'maintainers'

export interface CloudbaseCollections {
  collection: (name: IdentityCollection) => {
    doc: (id: string) => {
      get: () => Promise<{ data: unknown }>
      update: (options: { data: { revokedAtMs: number } }) => Promise<{ stats: { updated: number } }>
    }
    add: (options: { data: { _id: string } & Record<string, unknown> }) => Promise<{ _id: string }>
  }
}

export interface CloudbaseDatabase extends CloudbaseCollections {
  runTransaction: <Result>(work: (transaction: CloudbaseCollections) => Promise<Result>, retries: number) => Promise<Result>
}

export interface WechatCloud {
  readonly DYNAMIC_CURRENT_ENV: symbol | undefined
  init: (options: { env: symbol }) => void
  database: (options: { throwOnNotFound: false }) => CloudbaseDatabase
  getWXContext: () => unknown
}

function requiredEnv(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]
  if (!value || value.trim() !== value) {
    throw new Error(`云函数缺少有效的 ${name} 配置`)
  }
  return value
}

function readIdentityKey(environment: NodeJS.ProcessEnv): Buffer {
  const encoded = requiredEnv(environment, 'IDENTITY_HASH_KEY')
  const key = Buffer.from(encoded, 'base64url')
  if (key.length !== 32 || key.toString('base64url') !== encoded || !key.some(byte => byte !== 0)) {
    throw new Error('IDENTITY_HASH_KEY 需要 32 个随机字节的无填充 base64url 编码')
  }
  return key
}

async function readDocument(database: CloudbaseCollections, collection: IdentityCollection, id: string) {
  const { data } = await database.collection(collection).doc(id).get()
  if (data === null) {
    return null
  }
  if (typeof data !== 'object' || !('_id' in data) || data._id !== id) {
    throw new Error(`身份集合 ${collection} 返回了无效记录`)
  }
  return data as Record<string, unknown>
}

function readText(data: Record<string, unknown>, field: string): string {
  const value = data[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`身份记录的 ${field} 字段无效`)
  }
  return value
}

function readTime(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('身份记录的时间字段无效')
  }
  return value
}

function identityReader(getDatabase: () => CloudbaseCollections): Pick<IdentityStore, 'getUser' | 'getSession' | 'isMaintainerEnabled'> {
  return {
    async getUser(id) {
      const data = await readDocument(getDatabase(), 'users', id)
      return data && { id, nickname: readText(data, 'nickname') }
    },
    async getSession(tokenHash): Promise<IdentitySessionRecord | null> {
      const data = await readDocument(getDatabase(), 'sessions', tokenHash)
      return data && {
        tokenHash,
        userId: readText(data, 'userId'),
        appId: readText(data, 'appId'),
        environmentId: readText(data, 'environmentId'),
        expiresAtMs: readTime(data.expiresAtMs),
        revokedAtMs: data.revokedAtMs === null ? null : readTime(data.revokedAtMs),
      }
    },
    async isMaintainerEnabled(userId) {
      const data = await readDocument(getDatabase(), 'maintainers', userId)
      if (data && typeof data.enabled !== 'boolean') {
        throw new Error('维护角色的启用字段无效')
      }
      return data?.enabled === true
    },
  }
}

function identityTransaction(transaction: CloudbaseCollections): IdentityTransaction {
  async function insert(collection: IdentityCollection, data: { _id: string } & Record<string, unknown>) {
    const { _id } = await transaction.collection(collection).add({ data })
    if (_id !== data._id) {
      throw new Error(`身份集合 ${collection} 的插入结果无效`)
    }
  }

  return {
    ...identityReader(() => transaction),
    async getNicknameOwner(shortCode) {
      const data = await readDocument(transaction, 'nickname_claims', shortCode)
      return data && readText(data, 'userId')
    },
    insertNicknameClaim: (shortCode, userId) => insert('nickname_claims', { _id: shortCode, userId }),
    insertUser: ({ id, nickname }) => insert('users', { _id: id, nickname }),
    insertSession: ({ tokenHash, ...session }) => insert('sessions', { _id: tokenHash, ...session }),
    async revokeSession(tokenHash, revokedAtMs) {
      const { stats } = await transaction.collection('sessions').doc(tokenHash).update({ data: { revokedAtMs } })
      if (stats.updated !== 1) {
        throw new Error('会话撤销没有更新目标记录')
      }
    },
  }
}

const transactionRetries = 3
const initialRetryDelayMs = 25
const conflictCodes = new Set(['DATABASE_TRANSACTION_CONFLICT', 'DATABASE_DUPLICATE_WRITE'])

export function createCloudbaseIdentityStore(getDatabase: () => CloudbaseDatabase): IdentityStore {
  return {
    ...identityReader(getDatabase),
    async transaction(work) {
      const database = getDatabase()
      for (let attempt = 0; ; attempt++) {
        let documentErrorCanBeConflict = false
        try {
          return await database.runTransaction(async (transaction) => {
            try {
              return await work(identityTransaction(transaction))
            }
            catch (error) {
              // wx-server-sdk 4.0.2 把文档操作的部分冲突码归入 -501001。回调失败时由 SDK 尝试回滚后才重试，避免重放结果未知的提交。
              documentErrorCanBeConflict = typeof error === 'object' && error !== null && 'errCode' in error && error.errCode === -501001
              throw error
            }
          }, 0)
        }
        catch (error) {
          const conflict = typeof error === 'object' && error !== null && 'code' in error
            && typeof error.code === 'string' && conflictCodes.has(error.code)
          if (attempt === transactionRetries || !(conflict || documentErrorCanBeConflict)) {
            throw error
          }
          await setTimeout(initialRetryDelayMs * 2 ** attempt)
        }
      }
    },
  }
}

export function createCloudbaseBusinessHandler(cloud: WechatCloud, environment: NodeJS.ProcessEnv): BusinessHandler {
  const appId = requiredEnv(environment, 'PRECISION_WX_APPID')
  const environmentId = requiredEnv(environment, 'CLOUDBASE_ENV')
  const devTools = environment.ALLOW_WX_DEVTOOLS ?? 'false'
  if (devTools !== 'true' && devTools !== 'false') {
    throw new Error('ALLOW_WX_DEVTOOLS 需要配置为 true 或 false')
  }

  let database: CloudbaseDatabase | undefined
  const store = createCloudbaseIdentityStore(() => {
    if (!database) {
      const env = cloud.DYNAMIC_CURRENT_ENV
      if (env === undefined) {
        throw new Error('微信 SDK 未提供动态环境标志')
      }
      cloud.init({ env })
      database = cloud.database({ throwOnNotFound: false })
    }
    return database
  })

  return createBusinessHandler({
    appId,
    environmentId,
    allowDevTools: devTools === 'true',
    readWechatContext: () => cloud.getWXContext(),
    identity: createIdentityService({ store, identityHashKey: readIdentityKey(environment) }),
  })
}
