import type { CommunityStore, CommunityTransaction, MutationReceipt, PostRecord, PublicationScan, PublicationSortTuple, ReplyRecord } from '../../server/modules/community/index.ts'
import type { ModerationActionRecord, ModerationDependencies, ModerationReceipt, ModerationStore, ModerationTransaction, ReportCaseRecord, ReportRecord } from '../../server/modules/moderation/index.ts'
import { createCommunityService } from '../../server/modules/community/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { createMemoryIdentityStore } from '../../server/modules/identity/memory.ts'
import { closeReportCaseForAuthorDeletion, createModerationService, moderationCaseId } from '../../server/modules/moderation/index.ts'

export const initialTime = 1_800_000_000_000
export const dayMs = 24 * 60 * 60 * 1000

interface Rows {
  posts: Map<string, PostRecord>
  replies: Map<string, ReplyRecord>
  receipts: Map<string, MutationReceipt>
  reports: Map<string, ReportRecord>
  cases: Map<string, ReportCaseRecord>
  actions: Map<string, ModerationActionRecord>
  moderationReceipts: Map<string, ModerationReceipt>
  removalEffects: Map<string, Parameters<ModerationTransaction['stageTakeDownEffects']>[0]>
}

type Transaction = ModerationTransaction & CommunityTransaction
type Failure = 'putAction' | 'putModerationReceipt' | 'putReceipt' | 'stageTakeDownEffects'

function compare(a: PublicationSortTuple, b: PublicationSortTuple) {
  return a[0] - b[0] || Number(a[1] > b[1]) - Number(a[1] < b[1])
}

function scan(tuples: PublicationSortTuple[], { after, asOfMs, limit }: PublicationScan, order: 1 | -1) {
  const candidates = tuples.filter(tuple => tuple[0] <= asOfMs && (!after || order * compare(tuple, after) > 0))
  candidates.sort((a, b) => order * compare(a, b))
  return { tuples: candidates.slice(0, limit), hasMore: candidates.length > limit }
}

export async function fixture(readEvidenceImageIds?: ModerationDependencies['readEvidenceImageIds']) {
  let time = initialTime
  let version = 0
  let conflicts = 0
  let failure: Failure | undefined
  let rows: Rows = {
    posts: new Map(),
    replies: new Map(),
    receipts: new Map(),
    reports: new Map(),
    cases: new Map(),
    actions: new Map(),
    moderationReceipts: new Map(),
    removalEffects: new Map(),
  }
  const now = () => time
  const cursorSigningKey = new Uint8Array(32).fill(17)
  const identityStore = createMemoryIdentityStore()
  const identity = createIdentityService({ store: identityStore, identityHashKey: new Uint8Array(32).fill(3), now })

  async function session(name: string, canModerate = false) {
    const context = { appId: 'trusted-app', environmentId: 'trusted-env', openId: `wx-private-${name}` }
    const opened = await identity.open(context)
    if (!opened.ok) {
      throw new Error(opened.code)
    }
    const token = opened.data.sessionToken
    const authenticated = await identity.authenticate(context, token)
    if (!authenticated.ok) {
      throw new Error(authenticated.code)
    }
    const actor = authenticated.data
    identityStore.setMaintainerEnabled(actor.userId, canModerate)
    return { context, token, actor }
  }

  const [author, reader, other, maintainer, secondMaintainer] = await Promise.all([
    session('author'),
    session('reader'),
    session('other'),
    session('maintainer', true),
    session('second-maintainer', true),
  ])
  const getPost: CommunityStore['getPost'] = async id => structuredClone(rows.posts.get(id) ?? null)
  const getReply: CommunityStore['getReply'] = async id => structuredClone(rows.replies.get(id) ?? null)
  const scanLimits: number[] = []

  const store: ModerationStore = {
    async getReport(id) { return structuredClone(rows.reports.get(id) ?? null) },
    async getCase(target) { return structuredClone(rows.cases.get(moderationCaseId(target)) ?? null) },
    async scanReports(query) {
      scanLimits.push(query.limit)
      return scan([...rows.reports.values()].map(r => [r.reportedAtMs, r.reportId]), query, -1)
    },
  }

  async function runTransaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const readVersion = version
      const draft = structuredClone(rows)
      let written = false

      function write<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, fault?: Failure) {
        if (failure && failure === fault) {
          failure = undefined
          throw new Error('sensitive upstream diagnostic')
        }
        written = true
        map.set(key, value)
      }

      const result = await work({
        async getPost(id) { return draft.posts.get(id) ?? null },
        async getReply(id) { return draft.replies.get(id) ?? null },
        async getReceipt(id) { return draft.receipts.get(id) ?? null },
        async getReport(id) { return draft.reports.get(id) ?? null },
        async getCase(target) { return draft.cases.get(moderationCaseId(target)) ?? null },
        async getModerationReceipt(id) { return draft.moderationReceipts.get(id) ?? null },
        async putPost(post) { write(draft.posts, post.postId, post) },
        async putReply(reply) { write(draft.replies, reply.replyId, reply) },
        async putReceipt(id, receipt) { write(draft.receipts, id, receipt, 'putReceipt') },
        async putReport(report) { write(draft.reports, report.reportId, report) },
        async putCase(record) { write(draft.cases, moderationCaseId(record), record) },
        async putAction(record) { write(draft.actions, record.actionId, record, 'putAction') },
        async putModerationReceipt(id, receipt) { write(draft.moderationReceipts, id, receipt, 'putModerationReceipt') },
        async stageTakeDownEffects(removal) { write(draft.removalEffects, moderationCaseId(removal), removal, 'stageTakeDownEffects') },
      })
      if (!written) {
        return result
      }
      if (readVersion === version) {
        rows = draft
        version += 1
        return result
      }
      conflicts += 1
    }
    throw new Error('fixture transaction conflict retry limit')
  }

  const service = createModerationService({ identity, store, runTransaction, now, cursorSigningKey, readEvidenceImageIds })
  const community = createCommunityService({
    store: {
      getPost,
      getReply,
      async scanPosts(query) {
        const tuples: PublicationSortTuple[] = []
        for (const post of rows.posts.values()) {
          if (post.publishedAtMs !== undefined && (!query.category || post.category === query.category)) {
            tuples.push([post.publishedAtMs, post.postId])
          }
        }
        return scan(tuples, query, -1)
      },
      async scanReplies(query) {
        return scan([...rows.replies.values()].filter(r => r.postId === query.postId).map(r => [r.publishedAtMs, r.replyId]), query, 1)
      },
    },
    runTransaction: work => runTransaction(tx => work({
      ...tx,
      async putPost(post) {
        if (post.state === 'deleted' && post.deletedAtMs !== undefined) {
          await closeReportCaseForAuthorDeletion(tx, { targetType: 'post', targetId: post.postId }, post.revision - 1, post.deletedAtMs)
        }
        await tx.putPost(post)
      },
      async putReply(reply) {
        if (reply.state === 'deleted' && reply.deletedAtMs !== undefined) {
          await closeReportCaseForAuthorDeletion(tx, { targetType: 'reply', targetId: reply.replyId }, 1, reply.deletedAtMs)
        }
        await tx.putReply(reply)
      },
    })),
    now,
    cursorSigningKey,
    reviewText: async () => 'pass',
  })

  return {
    service,
    community,
    store,
    author,
    reader,
    other,
    maintainer,
    secondMaintainer,
    session,
    scanLimits,
    revokeMaintainer: () => identityStore.setMaintainerEnabled(maintainer.actor.userId, false),
    now,
    advance: (ms: number) => { time += ms },
    mutation: (requestId: string) => ({ requestId, startedAtMs: time }),
    seedPost(postId: string, extra: Partial<PostRecord> = {}) {
      rows.posts.set(postId, {
        postId,
        ownerId: author.actor.userId,
        nickname: author.actor.nickname,
        category: 'networkExperience',
        title: '网络体验',
        body: '帖子正文',
        submittedAtMs: now(),
        publishedAtMs: now(),
        state: 'published',
        revision: 1,
        replyCount: 0,
        ...extra,
      })
      version += 1
    },
    snapshot: () => structuredClone(rows),
    conflicts: () => conflicts,
    failNext: (fault: Failure) => { failure = fault },
  }
}
