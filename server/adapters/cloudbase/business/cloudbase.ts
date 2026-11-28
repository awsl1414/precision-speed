import type { CommunityAuthorDependencies } from '../../../modules/community-author/index.ts'
import type { CommunityTransaction, PostRecord } from '../../../modules/community/index.ts'
import type { IdentitySessionRecord, IdentityStore, IdentityTransaction } from '../../../modules/identity/index.ts'
import type { ModerationDependencies } from '../../../modules/moderation/index.ts'
import type { RankingService, ScoreCatalog } from '../../../modules/ranking/index.ts'
import type { CosOptions, CosUploadStorage } from '../media-cos/index.ts'
import type { CommunityCloudbaseDatabase } from './community-store.ts'
import type { BusinessHandler, BusinessHandlerWithCommunity, BusinessHandlerWithRanking } from './index.ts'
import type { MediaCloudbaseCollections, MediaCloudbaseQueries } from './media-database.ts'
import type { ModerationCloudbaseDatabase, ModerationCloudbaseTransaction, StageRelatedModerationEffects } from './moderation-store.ts'
import type { RankingCloudbaseCollections, RankingCloudbaseDatabase } from './ranking-store.ts'
import type { TopicCloudbaseCollections, TopicCloudbaseDatabase } from './topic-store.ts'
import { Buffer } from 'node:buffer'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { cancelPostImageReview, stagePostImageReview } from '../../../modules/community-media-review/index.ts'
import { createBindings } from '../../../modules/community-media/bindings.ts'
import { createCommunityMedia, isMediaImageIdList, MediaError } from '../../../modules/community-media/index.ts'
import { removePublicTopics } from '../../../modules/community-topics/index.ts'
import { CommunityError, createCommunityService } from '../../../modules/community/index.ts'
import { createIdentityService } from '../../../modules/identity/index.ts'
import { withCloudbaseImageReviewSubmissionTransaction } from '../media-maintenance/image-review-transaction.ts'
import { createCloudbaseCommunityAuthorService } from './community-author-store.ts'
import { createWechatTextReviewer } from './community-review.ts'
import { confirmCommunityScore, isCurrentPublication, readVerifiedAttachment, readVerifiedImages, validateCommunityScore } from './community-rich.ts'
import { cloudbaseCommunityTransaction, createCloudbaseCommunityStore } from './community-store.ts'
import { createBusinessHandler } from './index.ts'
import { cloudbaseCommunityMediaTransactions } from './media-assembly.ts'
import { cloudbaseMediaTransaction, createCloudbaseMediaStore } from './media-store.ts'
import { createCloudbaseModerationService } from './moderation-assembly.ts'
import { createCloudbaseRankingService, rateLimit } from './ranking-assembly.ts'
import { selectRankingRelease } from './ranking-release.ts'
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

type BusinessWriteCollections = ModerationCloudbaseTransaction & TopicCloudbaseCollections & MediaCloudbaseCollections & RankingCloudbaseCollections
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
  scoreCatalog?: ScoreCatalog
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
  { fetch, now = Date.now, mediaStorageForRequest, scoreCatalog, verifyPublishedContent, moderation: moderationEffects }: CloudbaseBusinessOptions = {},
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
  const mediaBindings = createBindings({ store: mediaStore, now, randomId: randomUUID, objectLeaseMs: sealLeaseMs })
  const communityStore = createCloudbaseCommunityStore(getCommunityDatabase)
  const imagesEnabled = Boolean(mediaConfig && mediaStorageForRequest)
  const scoreEnabled = scoreCatalog !== undefined || environment.SCORE_CATALOG_REVISION !== undefined
  let releaseCatalog: ScoreCatalog | undefined

  function runCommunityTransaction<T>(openId: string | null, work: (transaction: CommunityTransaction) => Promise<T>) {
    return runBusinessTransaction((raw) => {
      const { media, community } = cloudbaseCommunityMediaTransactions(raw, scope, mediaBindings)
      return withCloudbaseImageReviewSubmissionTransaction(raw, { scope, media, community }, review => work({
        ...community,
        topics: cloudbaseTopicTransaction(raw),
        images: {
          async bind(input) {
            try {
              await mediaBindings.bindPostImages(media, input)
            }
            catch (error) {
              if (error instanceof MediaError) {
                throw new CommunityError(error.code, error.issues)
              }
              throw error
            }
          },
          stage: input => stagePostImageReview(review, { ...input, openId: openId ?? '' }),
          cancel: (post, atMs) => cancelPostImageReview(review, post, atMs),
        },
        confirmScoreAttachment: (score, ownerId, acceptedAtMs, newAttachment) => confirmCommunityScore(
          raw,
          scope,
          score,
          ownerId,
          acceptedAtMs,
          newAttachment ? rateLimit(environment, 'RANKING_PUBLICATION') : undefined,
        ),
      }))
    })
  }

  async function readPublishedContent(candidate: PostRecord) {
    if (!candidate.reviewPublication) {
      return { imageIds: [] }
    }
    const content = await runBusinessTransaction(async (raw) => {
      const post = await cloudbaseCommunityTransaction(raw).getPost(candidate.postId)
      if (!isCurrentPublication(post, candidate)) {
        return null
      }
      const imageIds = await readVerifiedImages(cloudbaseMediaTransaction(raw, scope), post, post.revision)
      return { imageIds, attachment: readVerifiedAttachment(post) }
    })
    return content && isCurrentPublication(await communityStore.getPost(candidate.postId), candidate) ? content : null
  }

  const verifyAuthorPublication: NonNullable<CommunityAuthorDependencies['verifyPublishedContent']> = candidate =>
    runBusinessTransaction(async (raw) => {
      const post = await cloudbaseCommunityTransaction(raw).getPost(candidate.postId)
      if (!isCurrentPublication(post, candidate)) {
        return {}
      }
      const topicStore = cloudbaseTopicTransaction(raw)
      const links = await Promise.all(candidate.topicIds.map(id => topicStore.getTopicLink(id, post.postId)))
      const topicIds = links.flatMap(link => link && link.publishedAtMs === post.publishedAtMs ? [link.topicId] : [])
      const imageIds = await readVerifiedImages(cloudbaseMediaTransaction(raw, scope), post, post.revision, candidate.imageIds)
      return { imageIds, topicIds, ...(candidate.hasAttachment && readVerifiedAttachment(post) ? { attachment: true } : {}) }
    })

  const readReportImages: NonNullable<ModerationDependencies['readEvidenceImageIds']> = (_context, evidence) =>
    runBusinessTransaction(async (raw) => {
      const media = cloudbaseMediaTransaction(raw, scope)
      if ((await media.getReport(evidence.reportId, now()))?.targetId !== evidence.postId) {
        return []
      }
      const post = await cloudbaseCommunityTransaction(raw).getPost(evidence.postId)
      if (!post || (post.state !== 'published' && post.state !== 'takenDown' && post.state !== 'deleted')
        || post.revision !== evidence.targetRevision + (post.state === 'published' ? 0 : 1)) {
        return []
      }
      return readVerifiedImages(media, post, evidence.targetRevision, evidence.imageIds)
    })

  function grantStore(view: unknown, requested: unknown) {
    return {
      ...mediaStore,
      transaction: <T>(work: Parameters<typeof mediaStore.transaction<T>>[0]) => runBusinessTransaction((raw) => {
        const media = cloudbaseMediaTransaction(raw, scope)
        const community = cloudbaseCommunityTransaction(raw)
        return work({
          ...media,
          async getPost(id) {
            const post = await media.getPost(id)
            if (!post || (view !== 'report' && post.state !== 'published')) {
              return post
            }
            const current = await community.getPost(id)
            if (!current) {
              return null
            }
            const proofRevision = post.revision - (view === 'report' && (post.state === 'takenDown' || post.state === 'deleted') ? 1 : 0)
            const imageIds = await readVerifiedImages(media, current, proofRevision, isMediaImageIdList(requested) ? requested : [])
            return { ...post, imageIds }
          },
        })
      }),
    }
  }

  function mediaForRequest(runtimeContext: unknown) {
    if (mediaConfig && mediaStorageForRequest) {
      const { bucket, region, downloadBaseUrl } = mediaConfig
      const mediaOptions = {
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
      }
      return {
        ...createCommunityMedia(mediaOptions),
        issueImageGrant(sessionId: string | undefined, input: unknown) {
          const { view, imageIds } = input as { view?: unknown, imageIds?: unknown }
          return createCommunityMedia({ ...mediaOptions, store: grantStore(view, imageIds) }).issueImageGrant(sessionId, input)
        },
      }
    }
  }
  const cursorScope = JSON.stringify(['precision.community.cursor.v1', appId, environmentId])
  const cursorSigningKey = readKey(environment.CURSOR_SIGNING_KEY ?? '') ?? createHmac('sha256', identityHashKey).update(cursorScope).digest()
  const reviewText = createWechatTextReviewer({ appId, appSecret: environment.WX_APP_SECRET, fetch, now })
  const topicStore = createCloudbaseTopicStore(getCommunityDatabase)
  const communityAuthor = createCloudbaseCommunityAuthorService({
    getDatabase: getCommunityDatabase,
    scope,
    cursorSigningKey,
    now,
    verifyPublishedContent: verifyPublishedContent ?? verifyAuthorPublication,
    readBoundDraftId: ({ ownerId, postId, revision, imageIds }) => mediaStore.transaction(async (media) => {
      let draftId: string | undefined
      for (const imageId of imageIds) {
        const image = await media.getImage(imageId)
        if (image?.state !== 'bound' || image.ownerId !== ownerId || image.binding.postId !== postId
          || image.binding.revision !== revision || (draftId && draftId !== image.draftId)) {
          return undefined
        }
        draftId = image.draftId
      }
      return draftId
    }),
  })
  const topicCursorKey = createHmac('sha256', cursorSigningKey)
    .update(JSON.stringify(['precision.community.topic.cursor.v1', appId, environmentId]))
    .digest()
  const topics = createCloudbaseTopicService({ getDatabase: getCommunityDatabase, now, cursorSigningKey: topicCursorKey, readPublishedContent })
  const moderation = createCloudbaseModerationService({
    scope,
    getDatabase: getCommunityDatabase,
    runTransaction: runBusinessTransaction,
    identity,
    now,
    cursorSigningKey,
    withTransaction(raw, work) {
      const { media, community, moderation } = cloudbaseCommunityMediaTransactions(raw, scope, mediaBindings, async (transaction, removal, previousPost) => {
        if (previousPost?.topics?.length) {
          await removePublicTopics(cloudbaseTopicTransaction(transaction), previousPost)
        }
        await moderationEffects?.stageRelatedEffects?.(transaction, removal)
      })
      return withCloudbaseImageReviewSubmissionTransaction(raw, { scope, media, community }, review => work({
        ...moderation,
        async putPost(post) {
          if (post.state === 'takenDown' && isMediaImageIdList(post.imageIds, 1)) {
            await cancelPostImageReview(review, { postId: post.postId, revision: post.revision - 1, imageIds: post.imageIds }, now())
          }
          await moderation.putPost(post)
        },
      }))
    },
    readEvidenceImageIds: moderationEffects?.readEvidenceImageIds ?? readReportImages,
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
      runTransaction: work => runCommunityTransaction(openId, work),
      imagesEnabled,
      readPublishedContent,
      validateScoreAttachment: scoreEnabled
        ? (report, acceptedAtMs) => validateCommunityScore(
            report,
            scoreCatalog ?? (releaseCatalog ??= selectRankingRelease(environment.SCORE_CATALOG_REVISION ?? '').catalog),
            acceptedAtMs,
          )
        : undefined,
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
