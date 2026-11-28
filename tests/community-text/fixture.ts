import type { CommunityDependencies, CommunityStore, CommunityTransaction, MutationReceipt, PostRecord, PublicationSortTuple, ReplyRecord } from '../../server/modules/community/index.ts'
import { createCommunityService } from '../../server/modules/community/index.ts'

export const author = { userId: 'identity-author', nickname: '测速用户甲' }
export const reader = { userId: 'identity-reader', nickname: '测速用户乙' }
export const initialTime = 1_800_000_000_000
export const dayMs = 24 * 60 * 60 * 1000

interface Rows {
  posts: Map<string, PostRecord>
  replies: Map<string, ReplyRecord>
  receipts: Map<string, MutationReceipt>
}

interface FixtureOptions {
  reviewText?: CommunityDependencies['reviewText']
  staleIndex?: boolean
  beforeReplyScanReturn?: () => Promise<void>
}

function compare(a: PublicationSortTuple, b: PublicationSortTuple): number {
  const [aTime, aId] = a
  const [bTime, bId] = b
  return aTime - bTime || Number(aId > bId) - Number(aId < bId)
}

function scan(tuples: PublicationSortTuple[], query: { asOfMs: number, after: PublicationSortTuple | null, limit: number }, order: 1 | -1) {
  const { asOfMs, after, limit } = query
  const candidates = tuples.filter(tuple => tuple[0] <= asOfMs && (after === null || order * compare(tuple, after) > 0))
  candidates.sort((a, b) => order * compare(a, b))
  return { tuples: candidates.slice(0, limit), hasMore: candidates.length > limit }
}

export function fixture(options: FixtureOptions = {}) {
  let time = initialTime
  let revision = 0
  let conflicts = 0
  let failReceipt = false
  let rows: Rows = { posts: new Map(), replies: new Map(), receipts: new Map() }
  const store: CommunityStore = {
    async getPost(id) { return structuredClone(rows.posts.get(id) ?? null) },
    async getReply(id) { return structuredClone(rows.replies.get(id) ?? null) },
    async scanPosts(query) {
      const tuples = [...rows.posts.values()].flatMap((post): PublicationSortTuple[] => {
        if (post.publishedAtMs === undefined || (!options.staleIndex && post.state !== 'published') || (query.category !== undefined && post.category !== query.category)) {
          return []
        }
        return [[post.publishedAtMs, post.postId]]
      })
      return scan(tuples, query, -1)
    },
    async scanReplies(query) {
      const tuples = [...rows.replies.values()]
        .filter(reply => reply.postId === query.postId && (options.staleIndex || reply.state === 'published'))
        .map(reply => [reply.publishedAtMs, reply.replyId] as const)
      await options.beforeReplyScanReturn?.()
      return scan(tuples, query, 1)
    },
  }

  async function runTransaction<T>(work: (tx: CommunityTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const start = revision
      const snapshot = structuredClone(rows)
      let written = false
      const result = await work({
        async getPost(id) { return snapshot.posts.get(id) ?? null },
        async getReply(id) { return snapshot.replies.get(id) ?? null },
        async getReceipt(key) { return snapshot.receipts.get(key) ?? null },
        async putPost(post) {
          written = true
          snapshot.posts.set(post.postId, post)
        },
        async putReply(reply) {
          written = true
          snapshot.replies.set(reply.replyId, reply)
        },
        async putReceipt(key, receipt) {
          if (failReceipt) {
            failReceipt = false
            throw new Error('fixture store failure')
          }
          written = true
          snapshot.receipts.set(key, receipt)
        },
      })
      if (!written) {
        return result
      }
      if (start === revision) {
        rows = snapshot
        revision += 1
        return result
      }
      conflicts += 1
    }
    throw new Error('fixture transaction conflict retry limit')
  }

  const reviewCalls: string[] = []
  const service = createCommunityService({
    store,
    runTransaction,
    now: () => time,
    async reviewText(actor, input) {
      reviewCalls.push(input.kind)
      return options.reviewText ? options.reviewText(actor, input) : 'pass'
    },
    cursorSigningKey: new Uint8Array(32).fill(17),
  })

  return {
    service,
    reviewCalls,
    advance: (ms: number) => { time += ms },
    mutation: (requestId: string) => ({ requestId, startedAtMs: time }),
    seed: (post: PostRecord) => {
      rows.posts.set(post.postId, structuredClone(post))
      revision += 1
    },
    snapshot: () => structuredClone(rows),
    conflicts: () => conflicts,
    failNextReceipt: () => { failReceipt = true },
  }
}
