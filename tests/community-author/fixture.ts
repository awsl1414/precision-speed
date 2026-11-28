import type { CommunityCloudbaseDatabase } from '../../server/adapters/cloudbase/business/community-store.ts'
import type { CommunityAuthorDependencies } from '../../server/modules/community-author/index.ts'
import type { PostRecord } from '../../server/modules/community/contracts.ts'
import assert from 'node:assert/strict'
import { createCloudbaseIdentityStore } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { createCloudbaseCommunityAuthorService } from '../../server/adapters/cloudbase/business/community-author-store.ts'
import { handleCommunityAuthorRequest, isCommunityAuthorRequest } from '../../server/adapters/cloudbase/business/community-author.ts'
import { cloudbaseCommunityTransaction, createCloudbaseCommunityStore } from '../../server/adapters/cloudbase/business/community-store.ts'
import { parseRequest } from '../../server/adapters/cloudbase/business/request.ts'
import { createCommunityService } from '../../server/modules/community/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { appId, cloudbaseFixture, environmentId, initialTime } from '../cloud-community-route/cloudbase-fixture.ts'

export const scope = { appId, environmentId }
export const accountA = { ...scope, openId: 'author' }
export const accountB = { ...scope, openId: 'another-author' }
export const cursorSigningKey = new Uint8Array(32).fill(17)

export function authorFixture(verifyPublishedContent?: CommunityAuthorDependencies['verifyPublishedContent']) {
  const fixture = cloudbaseFixture()
  const { database, now } = fixture
  const communityDatabase: CommunityCloudbaseDatabase = database
  const identity = createIdentityService({
    store: createCloudbaseIdentityStore(() => database),
    identityHashKey: new Uint8Array(32).fill(23),
    now,
  })
  const authorReads = createCloudbaseCommunityAuthorService({ getDatabase: () => database, now, cursorSigningKey, scope, verifyPublishedContent })
  const verdict = { title: 'pass' as 'pass' | 'rejected' | 'unavailable' }
  const reviewCalls: string[] = []
  const community = createCommunityService({
    store: createCloudbaseCommunityStore(() => database),
    runTransaction: work => communityDatabase.runTransaction(tx => work(cloudbaseCommunityTransaction(tx)), 0),
    now,
    cursorSigningKey,
    async reviewText(_actor, { kind }) {
      reviewCalls.push(kind)
      return kind === 'postTitle' ? verdict.title : 'pass'
    },
  })
  return {
    ...fixture,
    authorReads,
    community,
    reviewCalls,
    verdict,
    identity,
    async login(context = accountA) {
      const login = await identity.open(context)
      assert.ok(login.ok)
      const { sessionToken } = login.data
      const session = await identity.authenticate(context, sessionToken)
      assert.ok(session.ok)
      return { sessionToken, actor: session.data }
    },
    async call(event: unknown, context: typeof accountA = accountA) {
      const parsed = parseRequest(event)
      assert.ok(parsed.ok && isCommunityAuthorRequest(parsed.request))
      return handleCommunityAuthorRequest(parsed.request, context, identity, authorReads)
    },
    seed(postId: string, ownerId: string, overrides: Omit<Partial<PostRecord>, 'reviewFailure'> & { reviewFailure?: unknown } = {}) {
      fixture.records.set(`posts/${postId}`, {
        _id: postId,
        ownerId,
        category: 'networkExperience',
        title: `帖子 ${postId}`,
        body: '网络体验',
        submittedAtMs: initialTime - 1,
        state: 'pending',
        revision: 1,
        ...overrides,
      })
    },
  }
}
