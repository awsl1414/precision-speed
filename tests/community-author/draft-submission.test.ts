import type { AuthorDraft } from '../../src/features/community-author/contracts.ts'
import type { IdentitySurface } from '../../src/features/identity/contracts.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { createAuthorDraft, createAuthorDraftSubmission } from '../../src/features/community-author/draft.ts'

// 回归：确定的保存曾因把 `command.attempt`（只有结果未知时才有值）当写入门槛，
// 在 `status: 'saved'` 上提前返回，`record()` 从不执行。表现是帖子已经发到 Hub，
// 页面却停在「确认发布」弹层里不落地——写成功与页面收敛脱节。
const savedPost = {
  postId: 'post-1',
  revision: 1,
  state: 'published' as const,
  submittedAtMs: 1_700_000_000_000,
  publishedAtMs: 1_700_000_000_000,
  title: '标题',
  imageCount: 0,
  category: 'networkExperience' as const,
  body: '正文',
  imageIds: [] as string[],
  topics: [] as string[],
}

const identity = {
  currentAccount: () => 'user-1',
  currentSession: () => ({ status: 'valid' as const, identity: { nickname: '测速用户', canModerate: false } }),
  getSnapshot: () => ({ session: { status: 'valid' as const, identity: { nickname: '测速用户', canModerate: false } }, prompt: null }),
  ensureSession: async () => ({ status: 'ready' as const, credential: { sessionToken: 'hub:1:user-1', expiresAtMs: Number.MAX_SAFE_INTEGER } }),
  refreshSession: async () => ({ status: 'valid' as const, identity: { nickname: '测速用户', canModerate: false } }),
  currentCredential: () => ({ sessionToken: 'hub:1:user-1', expiresAtMs: Number.MAX_SAFE_INTEGER }),
  invalidateSession: () => {},
  cancelLogin: () => {},
  login: async () => {},
  context: () => ({ nickname: '测速用户', canModerate: false }),
  subscribe: () => () => {},
  dispose: () => {},
} as unknown as IdentitySurface

function draft(): AuthorDraft {
  const value = createAuthorDraft('draft-1')
  value.text.category = 'networkExperience'
  value.text.title = '标题'
  value.text.body = '正文'
  value.owner = 'user-1'
  return value
}

test('确定的保存会落地记录，不停在确认弹层', async () => {
  const target = draft()
  const submission = createAuthorDraftSubmission({
    identity,
    author: { draftStatus: async () => ({ post: null }), myPost: async () => savedPost } as never,
    confirmation: {
      confirm: async (_command: unknown, authorize?: (token: string) => string | undefined) => {
        assert.equal(authorize?.('hub:1:user-1'), undefined)
        return { status: 'saved' as const, data: savedPost }
      },
    } as never,
    retain: () => {},
  })

  await submission.submit(target)

  assert.deepEqual(target.post, savedPost)
  assert.equal(target.attempt, undefined)
})
