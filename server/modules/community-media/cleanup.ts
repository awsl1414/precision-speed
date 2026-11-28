import type { MediaObject } from './model.ts'
import type { MediaCleanupCandidate, MediaTransaction } from './ports.ts'
import type { UploadDependencies } from './uploads.ts'
import { isMediaObjectKey, mediaLimits } from './model.ts'
import { retireUpload } from './uploads.ts'

type Claim = 'skipped' | 'cleaned' | 'paused' | { readonly key: string, readonly leaseUntilMs: number }

const maxCleanupFailures = 5
const firstRetryMs = 60_000

async function claimCandidate(tx: MediaTransaction, candidate: MediaCleanupCandidate, nowMs: number, leaseId: string, leaseMs: number): Promise<Claim> {
  if (candidate.kind === 'grant') {
    const grant = await tx.getGrant(candidate.id)
    if (!grant || grant.expiresAtMs > nowMs) {
      return 'skipped'
    }
    await tx.deleteGrant(grant.digest)
    return 'cleaned'
  }
  if (candidate.kind === 'image') {
    const image = await tx.getImage(candidate.id)
    if (!image || image.state === 'bound' || image.cleanupAtMs > nowMs) {
      return 'skipped'
    }
    if (image.state === 'retired') {
      await tx.deleteImage(image.imageId)
    }
    else {
      await retireUpload(tx, image, nowMs, 'expired')
    }
    return 'cleaned'
  }
  const object = await tx.getObject(candidate.id)
  if (!object || object.cleanupAtMs === null || object.cleanupAtMs > nowMs
    || (object.cleanupLease && object.cleanupLease.untilMs > nowMs)) {
    return 'skipped'
  }
  if (object.deleted) {
    await tx.deleteObject(object.key)
    return 'cleaned'
  }
  if (object.kind === 'derived' && object.evidence && await tx.hasEvidenceHold(object.evidence, nowMs)) {
    await tx.putObject({ ...object, cleanupAtMs: nowMs + mediaLimits.orphanGraceMs, cleanupLease: undefined })
    return 'skipped'
  }
  const failures = (object.failures ?? 0) + Number(!!object.cleanupLease)
  if (failures >= maxCleanupFailures) {
    await tx.putObject({ ...object, failures, cleanupAtMs: null, cleanupPaused: true, cleanupLease: undefined })
    return 'paused'
  }
  const leaseUntilMs = nowMs + leaseMs
  await tx.putObject({
    ...object,
    failures,
    cleanupAtMs: leaseUntilMs,
    cleanupLease: { id: leaseId, untilMs: leaseUntilMs },
  })
  return { key: object.key, leaseUntilMs }
}

function deletedObject(object: MediaObject, nowMs: number): MediaObject {
  if (object.kind === 'sealed' && object.outcome === 'pending') {
    object = { ...object, outcome: 'abandoned' }
  }
  return {
    ...object,
    deleted: true,
    cleanupAtMs: nowMs + mediaLimits.metadataRetentionMs,
    cleanupLease: undefined,
  }
}

export function createCleanup({ store, storage, now, randomId, objectLeaseMs }: UploadDependencies) {
  async function observeUnregisteredObject(key: string): Promise<boolean> {
    if (!isMediaObjectKey(key)) {
      return false
    }
    return store.transaction(async (tx) => {
      if (await tx.getObject(key)) {
        return false
      }
      await tx.putObject({ kind: 'orphan', key, cleanupAtMs: now() + mediaLimits.orphanGraceMs })
      return true
    })
  }

  async function cleanupMedia(limit = 50, stopAtMs = Number.MAX_SAFE_INTEGER) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new RangeError('清理批次应为 1 至 50 条')
    }
    const stats = { cleaned: 0, skipped: 0, retry: 0, paused: 0 }
    if (now() >= stopAtMs) {
      return stats
    }
    const candidates = await store.scanCleanup({ nowMs: now(), limit }, { stopAtMs })
    for (const candidate of candidates.slice(0, limit)) {
      if (now() >= stopAtMs) {
        break
      }
      const leaseId = randomId()
      const claim = await store.transaction(async (tx) => {
        const nowMs = now()
        return nowMs < stopAtMs ? claimCandidate(tx, candidate, nowMs, leaseId, objectLeaseMs) : 'skipped'
      }, { stopAtMs })
      if (typeof claim === 'string') {
        stats[claim] += 1
        continue
      }

      const deadlineMs = Math.min(claim.leaseUntilMs, stopAtMs)
      if (now() >= deadlineMs) {
        stats.skipped++
        continue
      }
      let deleted = false
      try {
        await storage.deleteObject({ key: claim.key, leaseUntilMs: deadlineMs })
        deleted = true
      }
      catch {
        // 删除结果未知时沿用同一个对象键重试，避免把仍存在的对象标记为已删除。
      }

      if (now() >= deadlineMs) {
        stats.skipped++
        continue
      }
      const outcome = await store.transaction(async (tx) => {
        const object = await tx.getObject(claim.key)
        const nowMs = now()
        if (!object?.cleanupLease || object.cleanupLease.id !== leaseId || Math.min(object.cleanupLease.untilMs, stopAtMs) <= nowMs) {
          return 'skipped'
        }
        if (deleted) {
          await tx.putObject(deletedObject(object, nowMs))
          return 'cleaned'
        }
        const failures = (object.failures ?? 0) + 1
        const paused = failures >= maxCleanupFailures
        await tx.putObject({
          ...object,
          failures,
          cleanupAtMs: paused ? null : nowMs + firstRetryMs * 2 ** (failures - 1),
          cleanupLease: undefined,
          cleanupPaused: paused,
        })
        return paused ? 'paused' : 'retry'
      }, { stopAtMs: deadlineMs })
      stats[outcome] += 1
    }
    return stats
  }

  async function resumeObjectCleanup(key: string): Promise<boolean> {
    return store.transaction(async (tx) => {
      const object = await tx.getObject(key)
      if (!object?.cleanupPaused) {
        return false
      }
      await tx.putObject({ ...object, failures: 0, cleanupPaused: false, cleanupAtMs: now() })
      return true
    })
  }

  return { observeUnregisteredObject, cleanupMedia, resumeObjectCleanup }
}
