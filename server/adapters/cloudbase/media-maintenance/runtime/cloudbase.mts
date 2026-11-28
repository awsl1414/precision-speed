import type { ClientRequest, IncomingMessage } from 'node:http'
import type { MediaCloudbaseQueries } from '../../business/media-database.ts'
import type { CloudbaseMediaScope } from '../../business/media-records.ts'
import type { CloudbaseImageReviewDatabase } from '../index.ts'
import type { CloudbaseInspectionDatabase, MediaInspectionConfig } from '../inspection-cursors.ts'
import type { MaintenanceBudget } from '../runner.ts'
import type { ScfMaintenanceInvocation, ScfMaintenancePersistence } from './scf.mts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import cloudbase from '@cloudbase/node-sdk'
import { cloudbaseMediaRunner, nodeCloudbaseMediaCollections } from '../../business/media-database.ts'
import { createCloudbaseMediaStore } from '../../business/media-store.ts'
import { unavailable } from '../../media-cos/client.ts'
import { createCloudbaseImageReviewStore } from '../index.ts'
import { createCloudbaseInspectionCursors } from '../inspection-cursors.ts'

type Request = (
  options: { readonly timeout?: number },
  callback: (error: Error | null, response?: IncomingMessage, body?: unknown) => void,
) => ClientRequest

const requestScope = new AsyncLocalStorage<MaintenanceBudget>()
let transportInstalled = false

function installBoundedSdkTransport() {
  if (transportInstalled) {
    return
  }
  const require = createRequire(import.meta.url)
  const transport = require('@cloudbase/node-sdk/dist/utils/request-core.js') as { request: Request }
  const { TcbApiHttpRequester } = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js') as {
    TcbApiHttpRequester: { prototype: { setSlowWarning: (timeout: number) => void } }
  }
  const send = transport.request
  const warn = TcbApiHttpRequester.prototype.setSlowWarning
  // 锁定的 SDK 未把 AbortSignal 传给 HTTP。保留 SDK 签名和序列化，并在最早截止销毁底层请求。
  transport.request = (options, callback) => {
    const scope = requestScope.getStore()
    if (!scope) {
      return send(options, callback)
    }
    scope.signal.throwIfAborted()
    const timeout = Math.min(options.timeout ?? 2500, scope.stopAtMs - Date.now())
    if (timeout <= 0) {
      return unavailable()
    }
    const request = send({ ...options, timeout }, callback)
    const cancel = () => request.destroy(new Error('配图维护数据库请求到期'))
    scope.signal.addEventListener('abort', cancel, { once: true })
    request.once('timeout', cancel)
    request.once('close', () => scope.signal.removeEventListener('abort', cancel))
    return request
  }
  // SDK 的慢请求定时器在传输抛错时仍会留存，由维护批次统一记录脱敏诊断。
  TcbApiHttpRequester.prototype.setSlowWarning = function (timeout) {
    if (!requestScope.getStore()) {
      warn.call(this, timeout)
    }
  }
  transportInstalled = true
}

export function createCloudbaseMaintenancePersistence({ scope, region, inspection, initialize = cloudbase.init }: {
  readonly scope: CloudbaseMediaScope
  readonly region: string
  readonly inspection?: MediaInspectionConfig
  readonly initialize?: typeof cloudbase.init
}) {
  installBoundedSdkTransport()

  return function openPersistence(invocation: ScfMaintenanceInvocation): ScfMaintenancePersistence {
    const { secretId, secretKey, sessionToken } = invocation.roleCredentials
    const database = initialize({
      env: scope.environmentId,
      region,
      secretId,
      secretKey,
      sessionToken,
      timeout: 2500,
      keepalive: false,
      retries: 0,
      debug: false,
    }).database() as unknown as CloudbaseImageReviewDatabase & MediaCloudbaseQueries & CloudbaseInspectionDatabase

    function getDatabase() {
      const budget = requestScope.getStore()
      if (!budget || Date.now() >= budget.stopAtMs) {
        return unavailable()
      }
      budget.signal.throwIfAborted()
      return database
    }

    const review = createCloudbaseImageReviewStore({ scope, getDatabase })
    const media = createCloudbaseMediaStore({ scope, getDatabase, runTransaction: cloudbaseMediaRunner(getDatabase, nodeCloudbaseMediaCollections) })
    const cursors = inspection && createCloudbaseInspectionCursors(scope, inspection, getDatabase)
    async function bounded<T>(budget: { stopAtMs: number, signal?: AbortSignal } | undefined, work: () => Promise<T>) {
      const stopAtMs = Math.min(budget?.stopAtMs ?? invocation.stopAtMs, invocation.stopAtMs)
      const remainingMs = stopAtMs - Date.now()
      if (remainingMs <= 0) {
        return unavailable()
      }
      const cancel = new AbortController()
      const signal = AbortSignal.any([invocation.signal, budget?.signal ?? invocation.signal, AbortSignal.timeout(remainingMs), cancel.signal])
      try {
        return await requestScope.run({ stopAtMs, signal }, work)
      }
      finally {
        cancel.abort()
      }
    }

    return {
      imageReview: {
        transaction: (work, budget) => bounded(budget, () => review.transaction(work)),
        scanDue: (query, budget) => bounded(budget, () => review.scanDue(query)),
      },
      media: {
        transaction: (work, budget) => bounded(budget, () => media.transaction(work)),
        scanCleanup: (query, budget) => bounded(budget, () => media.scanCleanup(query)),
      },
      purgeExpired: query => bounded(query, async () => (await review.purgeExpired(query)).removed),
      ...(cursors && { inspectionCursors: {
        read: (kind, budget) => bounded(budget, () => cursors.read(kind)),
        advance: (input, budget) => bounded(budget, () => cursors.advance(input)),
      } }),
    }
  }
}
