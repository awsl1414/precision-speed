import type { ImageReviewStore } from '../../../../modules/community-media-review/index.ts'
import type { MediaOptions, MediaStore, MediaStoreBudget } from '../../../../modules/community-media/index.ts'
import type { MediaObjectKind } from '../../../../modules/community-media/model.ts'
import type { CosOptions } from '../../media-cos/index.ts'
import type { MaintenanceBudget, MediaInspectionCursors, PurgeExpiredMediaReview } from '../runner.ts'
import type { ScfRoleCredentials } from './sts.mts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createCommunityMediaReview } from '../../../../modules/community-media-review/index.ts'
import { createCommunityMedia } from '../../../../modules/community-media/index.ts'
import { field, unavailable } from '../../media-cos/client.ts'
import { createCosDerivationStorage, createCosMaintenanceStorage, createCosReviewReader } from '../../media-cos/index.ts'
import { mediaPrefixes } from '../../media-cos/keys.ts'
import { createMaintenanceGateway } from '../gateway.ts'
import { createMaintenanceProcessor } from '../processing.ts'
import { createMaintenanceRunner } from '../runner.ts'
import { createAssumeReviewRole } from './sts.mts'

export interface ScfMaintenancePersistence {
  readonly imageReview: ImageReviewStore
  readonly media: MediaStore
  readonly purgeExpired: PurgeExpiredMediaReview
  readonly inspectionCursors?: MediaInspectionCursors
}

export interface ScfMaintenanceInvocation extends MaintenanceBudget {
  readonly roleCredentials: ScfRoleCredentials
}

export interface ScfMaintenanceOptions {
  readonly appId: string
  readonly appSecret: string
  readonly bucket: string
  readonly region: string
  readonly downloadBaseUrl: string
  readonly reviewRoleArn: string
  readonly functionTimeoutMs: number
  readonly reserveMs: number
  readonly reviewLeaseMs: number
  readonly mediaLeaseMs: number
  readonly inspectionKinds?: readonly MediaObjectKind[]
  readonly sanitizeEntry?: URL
  readonly openPersistence: (invocation: ScfMaintenanceInvocation) => ScfMaintenancePersistence | Promise<ScfMaintenancePersistence>
  readonly now?: () => number
  readonly randomId?: MediaOptions['randomId']
  readonly cosFetch?: typeof fetch
  readonly stsFetch?: typeof fetch
  readonly wechatFetch?: typeof fetch
}

function contextCredentials(context: unknown): ScfRoleCredentials {
  const names = ['TENCENTCLOUD_SECRETID', 'TENCENTCLOUD_SECRETKEY', 'TENCENTCLOUD_SESSIONTOKEN']
  const direct = names.map(name => field(context, name))
  const environment = field(context, 'environment')
  const fields = direct.every(value => value === undefined) && typeof environment === 'string' ? JSON.parse(environment) as unknown : context
  const [secretId, secretKey, sessionToken] = names.map(name => field(fields, name))
  if (typeof secretId !== 'string' || !/^[\w-]+$/.test(secretId)
    || typeof secretKey !== 'string' || !/^[\x21-\x7E]+$/.test(secretKey)
    || typeof sessionToken !== 'string' || !/^[\x21-\x7E]+$/.test(sessionToken)) {
    return unavailable()
  }
  return { secretId, secretKey, sessionToken }
}

function contextDeadline(context: unknown, enteredAtMs: number, now: () => number) {
  const remaining = typeof context === 'object' && context !== null && 'getRemainingTimeInMillis' in context
    ? context.getRemainingTimeInMillis
    : undefined
  const live = remaining !== undefined
  const base = live ? now() : enteredAtMs
  const value: unknown = typeof remaining === 'function' ? remaining.call(context) : remaining ?? field(context, 'time_limit_in_ms')
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? base + value : 0
}

export function createScfMediaMaintenance(options: ScfMaintenanceOptions) {
  const { now = Date.now, appId, appSecret, bucket, region, functionTimeoutMs, reserveMs, reviewLeaseMs, mediaLeaseMs } = options
  if (!appId || !appSecret || ![functionTimeoutMs, reserveMs, reviewLeaseMs, mediaLeaseMs].every(value => Number.isSafeInteger(value) && value > 0)
    || reserveMs >= functionTimeoutMs || Math.min(reviewLeaseMs, mediaLeaseMs) < functionTimeoutMs) {
    throw new TypeError('配图维护接入配置无效')
  }
  const kinds = [...new Set(options.inspectionKinds)]
  if (kinds.some(kind => !Object.hasOwn(mediaPrefixes, kind))) {
    throw new TypeError('对象巡检范围无效')
  }
  const invocationScope = new AsyncLocalStorage<ScfMaintenanceInvocation>()
  function activeInvocation() {
    const scope = invocationScope.getStore()
    return scope && !scope.signal.aborted && now() < scope.stopAtMs ? scope : unavailable()
  }
  const cos: CosOptions = {
    bucket,
    region,
    now,
    credentials: () => activeInvocation().roleCredentials,
    ...(options.cosFetch && { fetch: options.cosFetch }),
  }
  const maintenance = createCosMaintenanceStorage(cos)
  const derivation = createCosDerivationStorage(cos)
  const assumeReviewRole = createAssumeReviewRole({
    roleArn: options.reviewRoleArn,
    region,
    now,
    ...(options.stsFetch && { fetch: options.stsFetch }),
  })
  const reviewReader = createCosReviewReader({
    ...cos,
    credentials(stopAtMs) {
      const invocation = activeInvocation()
      return assumeReviewRole(invocation.roleCredentials, Math.min(invocation.stopAtMs, stopAtMs ?? invocation.stopAtMs))
    },
  })
  const gateway = createMaintenanceGateway({ appId, appSecret, reviewReader, now, fetch: options.wechatFetch })
  const runMaintenance = createMaintenanceRunner(now)

  return async function invoke(context: unknown, enteredAtMs = now()) {
    let deadlineMs: number
    try {
      deadlineMs = contextDeadline(context, enteredAtMs, now)
    }
    catch {
      deadlineMs = 0
    }
    const stopAtMs = Math.min(deadlineMs, enteredAtMs + functionTimeoutMs) - reserveMs
    return runMaintenance(stopAtMs, async (budget) => {
      const invocation = { ...budget, roleCredentials: contextCredentials(context) }
      const stores = await options.openPersistence(invocation)
      async function withinBudget<T>(requested: MediaStoreBudget | undefined, work: (scope: MaintenanceBudget) => Promise<T>) {
        const stopAtMs = Math.min(budget.stopAtMs, requested?.stopAtMs ?? budget.stopAtMs)
        const remainingMs = stopAtMs - now()
        if (budget.signal.aborted || !Number.isSafeInteger(remainingMs) || remainingMs <= 0) {
          return unavailable()
        }
        const signal = stopAtMs === budget.stopAtMs ? budget.signal : AbortSignal.any([budget.signal, AbortSignal.timeout(remainingMs)])
        const result = await work({ stopAtMs, signal })
        return !signal.aborted && now() < stopAtMs ? result : unavailable()
      }
      const reviewStore: ImageReviewStore = {
        transaction: (work, requested) => withinBudget(requested, scope => stores.imageReview.transaction(work, scope)),
        scanDue: (query, requested) => withinBudget(requested, scope => stores.imageReview.scanDue(query, scope)),
      }
      const mediaStore: MediaStore = {
        transaction: (work, requested) => withinBudget(requested, scope => stores.media.transaction(work, scope)),
        scanCleanup: (query, requested) => withinBudget(requested, scope => stores.media.scanCleanup(query, scope)),
      }
      const media = createCommunityMedia({
        store: mediaStore,
        storage: { signPost: unavailable, head: unavailable, copyIfMatch: unavailable, deleteObject: maintenance.deleteObject },
        bucket,
        downloadBaseUrl: options.downloadBaseUrl,
        uploadSafetyMs: 0,
        objectLeaseMs: mediaLeaseMs,
        now,
        ...(options.randomId && { randomId: options.randomId }),
      })
      const processor = createMaintenanceProcessor(media, derivation, now, options.sanitizeEntry)
      const review = createCommunityMediaReview({ appId, store: reviewStore, processor, gateway, leaseMs: reviewLeaseMs, now })
      const cursors = stores.inspectionCursors
      if (kinds.length && !cursors) {
        return unavailable()
      }
      return {
        review: () => invocationScope.run(invocation, () => review.runBatch(budget)),
        media: {
          cleanupMedia: (limit, stopAtMs) => invocationScope.run(invocation, () => media.cleanupMedia(limit, stopAtMs)),
          observeUnregisteredObject: media.observeUnregisteredObject,
        },
        purgeExpired: query => stores.purgeExpired(query),
        ...(kinds.length && cursors && { inspection: {
          kinds,
          cursors,
          listObjects: input => invocationScope.run(invocation, () => maintenance.listObjects(input)),
        } }),
      }
    })
  }
}
