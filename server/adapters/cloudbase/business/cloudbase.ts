import type { CommunityAuthorDependencies } from '../../../modules/community-author/index.ts'
import type { CommunityTransaction } from '../../../modules/community/index.ts'
import type { IdentitySessionRecord, IdentityStore, IdentityTransaction } from '../../../modules/identity/index.ts'
import type { ModerationDependencies } from '../../../modules/moderation/index.ts'
import type { RankingService } from '../../../modules/ranking/index.ts'
import type { CosOptions, CosUploadStorage } from '../media-cos/index.ts'
import type { CommunityCloudbaseDatabase } from './community-store.ts'
import type { BusinessHandler, BusinessHandlerWithCommunity, BusinessHandlerWithRanking } from './index.ts'
import type { MediaCloudbaseCollections, MediaCloudbaseQueries } from './media-database.ts'
import type { ModerationCloudbaseDatabase, ModerationCloudbaseTransaction, StageRelatedModerationEffects } from './moderation-store.ts'
import type { RankingCloudbaseDatabase } from './ranking-store.ts'
import type { TopicCloudbaseCollections, TopicCloudbaseDatabase } from './topic-store.ts'
import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { createCommunityMedia, MediaError } from '../../../modules/community-media/index.ts'
import { removePublicTopics } from '../../../modules/community-topics/index.ts'
import { createCommunityService } from '../../../modules/community/index.ts'
import { createIdentityService } from '../../../modules/identity/index.ts'
import { createCloudbaseCommunityAuthorService } from './community-author-store.ts'
import { createWechatTextReviewer } from './community-review.ts'
import { createCloudbaseCommunityStore } from './community-store.ts'
import { createBusinessHandler } from './index.ts'
import { createCloudbaseMediaStore } from './media-store.ts'
import { createCloudbaseModerationService } from './moderation-assembly.ts'
import { cloudbaseCommunityTransactionWithModeration } from './moderation-store.ts'
import { createCloudbaseRankingService } from './ranking-assembly.ts'
import { createCloudbaseTopicService } from './topic-assembly.ts'
import { cloudbaseTopicTransaction, createCloudbaseTopicStore } from './topic-store.ts'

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

interface TransactionalDatabase<Collections> {
  runTransaction: <Result>(work: (transaction: Collections) => Promise<Result>, retries: number) => Promise<Result>
}

export interface CloudbaseDatabase extends CloudbaseCollections, TransactionalDatabase<CloudbaseCollections> {}

export interface WechatCloud {
  readonly DYNAMIC_CURRENT_ENV: symbol | undefined
  init: (options: { env: symbol }) => void
  database: (options: { throwOnNotFound: false }) => CloudbaseDatabase
  getWXContext: () => unknown
}

type BusinessWriteCollections = ModerationCloudbaseTransaction & TopicCloudbaseCollections & MediaCloudbaseCollections
type BusinessDatabase = TransactionalDatabase<BusinessWriteCollections>
  & CloudbaseDatabase & CommunityCloudbaseDatabase & ModerationCloudbaseDatabase & TopicCloudbaseDatabase & MediaCloudbaseQueries

export interface WechatBusinessCloud extends WechatCloud {
  database: (options: { throwOnNotFound: false }) => BusinessDatabase
}

export interface WechatRankingCloud extends WechatBusinessCloud {
  database: (options: { throwOnNotFound: false }) => BusinessDatabase & RankingCloudbaseDatabase
}

interface CloudbaseBusinessOptions {
  fetch?: typeof globalThis.fetch
  now?: () => number
  mediaStorageForRequest?: (options: Pick<CosOptions, 'bucket' | 'region' | 'now' | 'fetch'>, runtimeContext: unknown) => CosUploadStorage
  verifyPublishedContent?: CommunityAuthorDependencies['verifyPublishedContent']
  moderation?: Pick<ModerationDependencies, 'readEvidenceImageIds'> & {
    stageRelatedEffects?: StageRelatedModerationEffects<ModerationCloudbaseTransaction>
  }
}

const uploadSafetyMs = 60 * 60_000
const sealLeaseMs = 60_000

function mediaConfiguration({ COS_BUCKET, COS_REGION, MEDIA_ORIGIN }: NodeJS.ProcessEnv) {
  if (!COS_BUCKET || !COS_REGION || !MEDIA_ORIGIN || !/^https:\/\/[^/?#\\\s]+\/?$/.test(MEDIA_ORIGIN)) {
    return undefined
  }
  const origin = URL.parse(MEDIA_ORIGIN)
  if (!origin || origin.username || origin.password || MEDIA_ORIGIN.includes('@')) {
    return undefined
  }
  return { bucket: COS_BUCKET, region: COS_REGION, downloadBaseUrl: `${origin.origin}/v1/community/image` }
}

function requiredEnv(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]
  if (!value || value.trim() !== value) {
    throw new Error(`云函数缺少有效的 ${name} 配置`)
  }
  return value
}

function readKey(encoded: string): Buffer | undefined {
  const key = Buffer.from(encoded, 'base64url')
  if (key.length === 32 && key.toString('base64url') === encoded && key.some(byte => byte !== 0)) {
    return key
  }
}

function readIdentityKey(environment: NodeJS.ProcessEnv): Buffer {
  const key = readKey(requiredEnv(environment, 'IDENTITY_HASH_KEY'))
  if (!key) {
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

async function runCloudbaseTransaction<Collections, Result>(
  database: TransactionalDatabase<Collections>,
  work: (transaction: Collections) => Promise<Result>,
): Promise<Result> {
  for (let attempt = 0; ; attempt++) {
    let documentErrorCanBeConflict = false
    try {
      return await database.runTransaction(async (transaction) => {
        try {
          return await work(transaction)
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
}

export function createCloudbaseIdentityStore(getDatabase: () => CloudbaseDatabase): IdentityStore {
  return {
    ...identityReader(getDatabase),
    transaction: async work => runCloudbaseTransaction(getDatabase(), transaction => work(identityTransaction(transaction))),
  }
}

export function createCloudbaseBusinessHandler(cloud: WechatRankingCloud, environment: NodeJS.ProcessEnv, options?: CloudbaseBusinessOptions): BusinessHandlerWithRanking
export function createCloudbaseBusinessHandler(cloud: WechatBusinessCloud, environment: NodeJS.ProcessEnv, options?: CloudbaseBusinessOptions): BusinessHandlerWithCommunity
export function createCloudbaseBusinessHandler(cloud: WechatCloud, environment: NodeJS.ProcessEnv): BusinessHandler
export function createCloudbaseBusinessHandler(
  cloud: WechatCloud,
  environment: NodeJS.ProcessEnv,
  { fetch, now = Date.now, mediaStorageForRequest, verifyPublishedContent, moderation: moderationEffects }: CloudbaseBusinessOptions = {},
): BusinessHandlerWithRanking {
  const appId = requiredEnv(environment, 'PRECISION_WX_APPID')
  const environmentId = requiredEnv(environment, 'CLOUDBASE_ENV')
  const devTools = environment.ALLOW_WX_DEVTOOLS ?? 'false'
  if (devTools !== 'true' && devTools !== 'false') {
    throw new Error('ALLOW_WX_DEVTOOLS 需要配置为 true 或 false')
  }

  let database: CloudbaseDatabase | undefined
  function getDatabase() {
    if (!database) {
      const env = cloud.DYNAMIC_CURRENT_ENV
      if (env === undefined) {
        throw new Error('微信 SDK 未提供动态环境标志')
      }
      cloud.init({ env })
      database = cloud.database({ throwOnNotFound: false })
    }
    return database
  }

  function getCommunityDatabase(): BusinessDatabase {
    const database = getDatabase()
    if (!('command' in database)) {
      throw new Error('微信 SDK 未提供社区数据库查询接口')
    }
    return database as BusinessDatabase
  }

  function runBusinessTransaction<T>(work: (transaction: BusinessWriteCollections) => Promise<T>) {
    return runCloudbaseTransaction(getCommunityDatabase(), work)
  }

  function runCommunityTransaction<T>(work: (transaction: CommunityTransaction) => Promise<T>) {
    return runBusinessTransaction(transaction => work({
      ...cloudbaseCommunityTransactionWithModeration(transaction),
      topics: cloudbaseTopicTransaction(transaction),
    }))
  }

  function getRankingDatabase(): RankingCloudbaseDatabase {
    const database = getDatabase()
    if (!('command' in database)) {
      throw new Error('微信 SDK 未提供排行数据库查询接口')
    }
    return database as BusinessDatabase & RankingCloudbaseDatabase
  }

  const identityHashKey = readIdentityKey(environment)
  const identity = createIdentityService({ store: createCloudbaseIdentityStore(getDatabase), identityHashKey, now })
  const scope = { appId, environmentId }
  const mediaConfig = mediaConfiguration(environment)
  const mediaStore = createCloudbaseMediaStore({
    scope,
    getDatabase: getCommunityDatabase,
    runTransaction: work => runCloudbaseTransaction(getCommunityDatabase(), work),
  })
  function mediaForRequest(runtimeContext: unknown) {
    if (mediaConfig && mediaStorageForRequest) {
      const { bucket, region, downloadBaseUrl } = mediaConfig
      return createCommunityMedia({
        bucket,
        downloadBaseUrl,
        store: mediaStore,
        storage: {
          ...mediaStorageForRequest({ bucket, region, now, fetch }, runtimeContext),
          async deleteObject() {
            // 物理删除由维护函数的独立运行角色执行。
            throw new MediaError('UNAVAILABLE')
          },
        },
        now,
        uploadSafetyMs,
        objectLeaseMs: sealLeaseMs,
      })
    }
  }
  const cursorScope = JSON.stringify(['precision.community.cursor.v1', appId, environmentId])
  const cursorSigningKey = readKey(environment.CURSOR_SIGNING_KEY ?? '') ?? createHmac('sha256', identityHashKey).update(cursorScope).digest()
  const reviewText = createWechatTextReviewer({ appId, appSecret: environment.WX_APP_SECRET, fetch, now })
  const communityStore = createCloudbaseCommunityStore(getCommunityDatabase)
  const topicStore = createCloudbaseTopicStore(getCommunityDatabase)
  const communityAuthor = createCloudbaseCommunityAuthorService({
    getDatabase: getCommunityDatabase,
    scope,
    cursorSigningKey,
    now,
    verifyPublishedContent,
  })
  const topicCursorKey = createHmac('sha256', cursorSigningKey)
    .update(JSON.stringify(['precision.community.topic.cursor.v1', appId, environmentId]))
    .digest()
  const topics = createCloudbaseTopicService({ getDatabase: getCommunityDatabase, now, cursorSigningKey: topicCursorKey })
  const moderation = createCloudbaseModerationService({
    scope,
    getDatabase: getCommunityDatabase,
    runTransaction: runBusinessTransaction,
    identity,
    now,
    cursorSigningKey,
    async stageRelatedEffects(transaction, removal, previousPost) {
      if (previousPost?.topics?.length) {
        await removePublicTopics(cloudbaseTopicTransaction(transaction), previousPost)
      }
      await moderationEffects?.stageRelatedEffects?.(transaction, removal)
    },
    readEvidenceImageIds: moderationEffects?.readEvidenceImageIds,
  })
  let ranking: RankingService | undefined
  function rankingForRequest() {
    if (environment.SCORE_CATALOG_REVISION !== undefined) {
      return ranking ??= createCloudbaseRankingService({
        scope,
        getDatabase: getRankingDatabase,
        runTransaction: work => runCloudbaseTransaction(getRankingDatabase(), work),
        identity,
        identityHashKey,
        environment,
        now,
      })
    }
  }

  return createBusinessHandler({
    appId,
    environmentId,
    allowDevTools: devTools === 'true',
    readWechatContext: () => cloud.getWXContext(),
    identity,
    communityForRequest: openId => createCommunityService({
      store: communityStore,
      runTransaction: runCommunityTransaction,
      now,
      cursorSigningKey,
      reviewText: (_actor, input) => reviewText(openId, input),
      topics: { store: topicStore, reviewTopicName: (_actor, text) => reviewText(openId, { kind: 'postTitle', text }) },
    }),
    communityAuthor,
    mediaForRequest,
    topics,
    rankingForRequest,
    moderation,
    now,
  })
}
