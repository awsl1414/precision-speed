import type { ImageReviewCandidate, ImageReviewStore } from '../../../modules/community-media-review/index.ts'
import type { CloudbaseMediaScope, MediaDocument } from '../business/media-records.ts'
import type { CloudbaseImageReviewDatabase, NodeImageReviewCollections, ReviewCollection } from './image-review-database.ts'
import { imageReviewWorkKind } from '../../../modules/community-media-review/index.ts'
import { cloudbaseMediaRunner, nodeResult } from '../business/media-database.ts'
import { digest, integer, record } from '../business/media-records.ts'
import { getReviewDocument, nodeImageReviewCollections } from './image-review-database.ts'
import {
  activeInboxStates,
  activeWorkStates,
  inactiveInboxStates,
  inactiveWorkStates,
  invalidReviewRecord,
  readInbox,
  readTrace,
  readWork,
  reviewScopeFields,
} from './image-review-records.ts'
import { runImageReviewTransaction } from './image-review-transaction.ts'

export type { CloudbaseImageReviewDatabase, CloudbaseImageReviewSubmissionCollections } from './image-review-database.ts'
export { withCloudbaseImageReviewSubmissionTransaction } from './image-review-transaction.ts'

interface ScanWindow {
  readonly nowMs: number
  readonly limit: number
}

type CandidateKind = ImageReviewCandidate['kind'] | 'trace'
interface Candidate {
  kind: CandidateKind
  id: string
  time: number
}

interface Scan {
  kind: CandidateKind
  state?: string
}

const maxCandidates = 50
const collections = { work: 'work_items', inbox: 'moderation_inbox', trace: 'moderation_traces' } as const
const dueScans = [
  ...activeWorkStates.map(state => ({ kind: 'work' as const, state })),
  ...activeInboxStates.map(state => ({ kind: 'inbox' as const, state })),
]
const expiredScans = [
  ...inactiveWorkStates.map(state => ({ kind: 'work' as const, state })),
  ...inactiveInboxStates.map(state => ({ kind: 'inbox' as const, state })),
  { kind: 'trace' as const },
]

function compare(left: Candidate, right: Candidate) {
  return left.time - right.time
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    || (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0)
}

async function scan(
  database: CloudbaseImageReviewDatabase,
  scope: CloudbaseMediaScope,
  { nowMs, limit: requested }: ScanWindow,
  scans: readonly Scan[],
  field: 'nextRunAtMs' | 'purgeAtMs',
): Promise<Candidate[]> {
  integer(nowMs)
  const limit = Math.min(integer(requested, 1), maxCandidates)
  const { command } = database
  const batches = await Promise.all(scans.map(async ({ kind, state }) => {
    const filter = {
      ...reviewScopeFields(scope, kind === 'inbox'),
      ...(kind === 'work' && { kind: imageReviewWorkKind }),
      ...(state !== undefined && { state }),
      [field]: command.and([command.gte(0), command.lte(nowMs)]),
    }
    const result = await database.collection(collections[kind]).where(filter).orderBy(field, 'asc').orderBy('_id', 'asc').field({ _id: true, [field]: true }).limit(limit).get()
    const { data } = nodeResult(result)
    if (!Array.isArray(data) || data.length > limit) {
      invalidReviewRecord()
    }
    let previous: Candidate | undefined
    return data.map((value) => {
      const row = record(value)
      const candidate = { kind, id: digest(row._id), time: integer(row[field], 0, nowMs) }
      if (previous && compare(previous, candidate) >= 0) {
        invalidReviewRecord()
      }
      previous = candidate
      return candidate
    })
  }))

  const seen = new Set<string>()
  const candidates: Candidate[] = []
  for (const candidate of batches.flat().sort(compare)) {
    const address = `${candidate.kind}/${candidate.id}`
    if (!seen.has(address)) {
      seen.add(address)
      candidates.push(candidate)
      if (candidates.length === limit) {
        break
      }
    }
  }
  return candidates
}

function canPurge(row: MediaDocument | null, collection: ReviewCollection, scope: CloudbaseMediaScope, nowMs: number) {
  if (collection === 'moderation_traces') {
    const trace = readTrace(row, scope)
    return trace !== null && trace.purgeAtMs <= nowMs
  }
  if (collection === 'work_items') {
    const work = readWork(row, scope)
    return work !== null && (work.state === 'done' || work.state === 'cancelled') && work.purgeAtMs <= nowMs
  }
  const inbox = readInbox(row, scope)
  return inbox !== null && (inbox.state === 'processed' || inbox.state === 'archived') && inbox.purgeAtMs <= nowMs
}

export interface CloudbaseImageReviewStore extends ImageReviewStore {
  purgeExpired: (window: ScanWindow) => Promise<{ scanned: number, removed: number }>
}

export function createCloudbaseImageReviewStore({ scope, getDatabase }: {
  scope: CloudbaseMediaScope
  getDatabase: () => CloudbaseImageReviewDatabase
}): CloudbaseImageReviewStore {
  if (!scope.appId || scope.appId.trim() !== scope.appId
    || !scope.environmentId || scope.environmentId.trim() !== scope.environmentId) {
    throw new TypeError('配图审核云环境配置无效')
  }
  const run = cloudbaseMediaRunner(getDatabase, (raw: NodeImageReviewCollections) => raw)
  return {
    transaction: work => run(raw => runImageReviewTransaction(raw, scope, work)),
    async scanDue(window) {
      const candidates = await scan(getDatabase(), scope, window, dueScans, 'nextRunAtMs')
      return candidates.flatMap(({ kind, id }) => kind === 'trace' ? [] : [{ kind, id }])
    },
    async purgeExpired(window) {
      const candidates = await scan(getDatabase(), scope, window, expiredScans, 'purgeAtMs')
      let removed = 0
      for (const { kind, id } of candidates) {
        const name = collections[kind]
        const deleted = await run(async (raw) => {
          const document = nodeImageReviewCollections(raw).collection(name).doc(id)
          if (!canPurge(await getReviewDocument(document, id), name, scope, window.nowMs)) {
            return false
          }
          const { stats } = await document.remove()
          if (stats.removed !== 1) {
            invalidReviewRecord()
          }
          return true
        })
        removed += Number(deleted)
      }
      return { scanned: candidates.length, removed }
    },
  }
}
