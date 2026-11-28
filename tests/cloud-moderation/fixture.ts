import type { ModerationCloudbaseCollections, ModerationCloudbaseDatabase, ModerationCloudbaseTransaction, StageRelatedModerationEffects } from '../../server/adapters/cloudbase/business/moderation-store.ts'
import type { ModerationDependencies } from '../../server/modules/moderation/index.ts'
import type { ModerationInputByOperation, ModerationOperation } from '../../shared/cloud/moderation.ts'
import assert from 'node:assert/strict'
import { createCloudbaseIdentityStore } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { createCloudbaseCommunityStore } from '../../server/adapters/cloudbase/business/community-store.ts'
import { createCloudbaseModerationService } from '../../server/adapters/cloudbase/business/moderation-assembly.ts'
import { cloudbaseCommunityTransactionWithModeration } from '../../server/adapters/cloudbase/business/moderation-store.ts'
import { handleModerationRequest, isModerationRequest } from '../../server/adapters/cloudbase/business/moderation.ts'
import { parseRequest } from '../../server/adapters/cloudbase/business/request.ts'
import { createCommunityService } from '../../server/modules/community/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { appId, cloudbaseFixture, environmentId } from '../cloud-community-route/cloudbase-fixture.ts'

type ExtensionTransaction = ModerationCloudbaseTransaction & {
  collection: (name: 'topics' | 'topic_links') => ReturnType<ModerationCloudbaseCollections['collection']>
}

interface Options {
  stageRelatedEffects?: StageRelatedModerationEffects<ExtensionTransaction>
  readEvidenceImageIds?: ModerationDependencies['readEvidenceImageIds']
}

export const dayMs = 24 * 60 * 60 * 1000

export async function moderationFixture(options: Options = {}) {
  const fixture = cloudbaseFixture()
  const database = fixture.database as unknown as ModerationCloudbaseDatabase
  const now = fixture.now
  const cursorSigningKey = new Uint8Array(32).fill(11)
  const identity = createIdentityService({
    store: createCloudbaseIdentityStore(() => fixture.database),
    identityHashKey: new Uint8Array(32).fill(5),
    now,
  })

  async function runTransaction<T>(work: (transaction: ExtensionTransaction) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await database.runTransaction(transaction => work(transaction as ExtensionTransaction), 0)
      }
      catch (error) {
        const code = (error as { code?: string }).code
        if (attempt === 3 || (code !== 'DATABASE_TRANSACTION_CONFLICT' && code !== 'DATABASE_DUPLICATE_WRITE')) {
          throw error
        }
      }
    }
  }

  const scope = { appId, environmentId }
  function makeModerationService(serviceScope = scope) {
    return createCloudbaseModerationService({
      scope: serviceScope,
      getDatabase: () => database,
      runTransaction,
      identity,
      now,
      cursorSigningKey,
      ...options,
    })
  }
  const moderation = makeModerationService()
  const community = createCommunityService({
    store: createCloudbaseCommunityStore(() => fixture.database),
    runTransaction: work => runTransaction(tx => work(cloudbaseCommunityTransactionWithModeration(tx))),
    now,
    cursorSigningKey,
    reviewText: async () => 'pass',
  })

  function seed(name: string, id: string, fields: Record<string, unknown>) {
    fixture.records.set(`${name}/${id}`, { ...fields, _id: id })
  }

  async function open(name: string, canModerate = false) {
    const context = { ...scope, openId: `trusted-${name}` }
    const opened = await identity.open(context)
    assert.ok(opened.ok)
    const token = opened.data.sessionToken
    const session = await identity.authenticate(context, token)
    assert.ok(session.ok)
    const actor = session.data
    if (canModerate) {
      seed('maintainers', actor.userId, { enabled: true })
    }

    function request<Op extends ModerationOperation>(op: Op, input: ModerationInputByOperation[Op], requestId?: string) {
      return { v: 1, op, input, sessionToken: token, ...(requestId === undefined ? {} : { mutation: fixture.mutation(requestId) }) }
    }

    function send(event: unknown, service = moderation) {
      const parsed = parseRequest(event)
      assert.ok(parsed.ok && isModerationRequest(parsed.request))
      return handleModerationRequest(parsed.request, context, service)
    }

    return { actor, context, token, request, send }
  }

  const author = await open('author')
  const reader = await open('reader')
  const other = await open('other')
  const maintainer = await open('maintainer', true)

  return {
    ...fixture,
    database,
    moderation,
    makeModerationService,
    community,
    author,
    reader,
    other,
    maintainer,
    open,
    seed,
    snapshot: () => structuredClone(fixture.records),
    recordsIn(name: string) {
      return [...fixture.records].filter(([key]) => key.startsWith(`${name}/`)).map(([, entry]) => entry)
    },
    seedPost(id: string, fields: Record<string, unknown> = {}) {
      seed('posts', id, {
        ownerId: author.actor.userId,
        nickname: author.actor.nickname,
        category: 'networkExperience',
        title: '旧版纯文字帖子',
        body: '网络体验正文',
        submittedAtMs: now(),
        publishedAtMs: now(),
        revision: 1,
        replyCount: 0,
        state: 'published',
        ...fields,
      })
    },
    seedReply(id: string, postId: string) {
      seed('replies', id, {
        postId,
        ownerId: author.actor.userId,
        nickname: author.actor.nickname,
        body: '旧版纯文字回复',
        publishedAtMs: now(),
        state: 'published',
      })
    },
  }
}
