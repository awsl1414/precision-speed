import type { CommunityMediaDraft } from '../../src/features/community-media/index.ts'
import type { HubCommunityClient } from '../../src/features/community/hub-r7-client.ts'
import type { ConfirmedAction } from '../../src/features/community/hub-r7-ledger.ts'
import type { PostSubmissionInput, WriteCommand, WritePreparation } from '../../src/features/community/write.ts'
import type { HubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthorDraft, createAuthorDraftSubmission } from '../../src/features/community-author/draft.ts'
import { createHubCommunityWriter } from '../../src/features/community/hub-write.ts'
import { communityCommand } from '../../src/features/community/write.ts'
import { createIdentityGate } from '../../src/features/identity/gate.ts'

// 回归：带图片发帖曾走到 `WritePreparation`（页面先上传图片才能拿到 `imageIds`），
// 而写入器的确认分支直接把它拒掉，Hub 一条 `POST /community/posts` 都没收到。
// 这些用例用真实的 `createHubCommunityWriter`，只把 R7 客户端桩成可断言的记录器。

const unresolvedMessage = '暂时无法完成该操作，请稍后重试。'
const time = 1_700_000_000_000
const published = { postId: 'post-1', revision: 1, submittedAtMs: time, state: 'published' as const, publishedAtMs: time }

type AuthorDraft = ReturnType<typeof createAuthorDraft>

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
} as unknown as HubCommunityIdentity

const text: PostSubmissionInput = {
  draftId: 'draft-1',
  category: 'networkExperience',
  title: '标题',
  body: '正文',
  imageIds: [],
}

const imageIds = ['img-1', 'img-2']
const imageInput: PostSubmissionInput = { ...text, imageIds }

/** R7 客户端替身：记录 `prepareFirstPost` 与 `confirm`，两者都不发网络。 */
function stubClient() {
  const prepared: Array<{ readonly input: unknown, readonly action: unknown }> = []
  const confirmed: ConfirmedAction<unknown>[] = []
  const client = {
    prepareFirstPost(input: unknown, action: unknown) {
      prepared.push({ input, action })
      return { ok: true as const, value: Object.freeze({}) as ConfirmedAction<unknown> }
    },
    confirm(handle: ConfirmedAction<unknown>) {
      confirmed.push(handle)
      return { cancel: () => {}, result: Promise.resolve({ attribution: 'confirmed', receipt: published, httpStatus: 201 }) }
    },
  } as unknown as HubCommunityClient
  return { client, prepared, confirmed }
}

function writer(client: HubCommunityClient) {
  let keys = 0
  const confirmation = createHubCommunityWriter({
    identity,
    client,
    gate: createIdentityGate(identity),
    createActionKey: () => `action-${++keys}`,
  })(() => {})
  return { confirmation, keys: () => keys }
}

function preparation(result: WriteCommand<'community.submitPost'> | { message: string }) {
  return {
    op: 'community.submitPost',
    prepare: async () => result,
  } satisfies WritePreparation<'community.submitPost'>
}

function sentImages(prepared: readonly { readonly input: unknown }[]): readonly string[] {
  return (prepared[0]?.input as { imageIds?: readonly string[] } | undefined)?.imageIds ?? []
}

test('带图片发帖先按会话准备出命令，再照常发出请求', async () => {
  const hub = stubClient()
  const { confirmation, keys } = writer(hub.client)
  const order: string[] = []
  const source = {
    op: 'community.submitPost',
    prepare: async () => {
      order.push('prepare')
      return communityCommand('community.submitPost', imageInput)
    },
  } satisfies WritePreparation<'community.submitPost'>

  const outcome = await confirmation.confirm(source, (token) => {
    order.push('authorize')
    assert.equal(token, 'hub:1:user-1')
    return undefined
  })

  // 页面在 authorize 里才拿到最终命令并登记提交中的草稿，所以准备必须先跑完。
  assert.deepEqual(order, ['prepare', 'authorize'])
  assert.equal(outcome.status, 'saved')
  assert.deepEqual(outcome.status === 'saved' && outcome.data, published)
  assert.equal(hub.prepared.length, 1)
  assert.deepEqual(sentImages(hub.prepared), imageIds)
  assert.equal(hub.confirmed.length, 1)
  assert.equal(keys(), 1)
  confirmation.dispose()
})

test('图片上传被取消时返回 cancelled，不准备也不发送', async () => {
  const hub = stubClient()
  const { confirmation } = writer(hub.client)

  const outcome = await confirmation.confirm(preparation({ message: '' }))

  assert.equal(outcome.status, 'cancelled')
  assert.equal(hub.prepared.length, 0)
  assert.equal(hub.confirmed.length, 0)
  confirmation.dispose()
})

test('图片未全部上传时按准备的文案失败，不改写成「暂时无法完成该操作」', async () => {
  const hub = stubClient()
  const { confirmation } = writer(hub.client)
  const message = '图片未全部上传。请重试失败的图片，或移除后重新确认。'

  const outcome = await confirmation.confirm(preparation({ message }))

  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.status === 'failed' && outcome.message, message)
  assert.notEqual(outcome.status === 'failed' && outcome.message, unresolvedMessage)
  assert.equal(outcome.status === 'failed' && outcome.error?.code, 'BAD_REQUEST')
  assert.equal(hub.prepared.length, 0)
  assert.equal(hub.confirmed.length, 0)
  confirmation.dispose()
})

test('同一个准备对象再次确认复用原句柄，不重新准备也不换动作键', async () => {
  const hub = stubClient()
  const { confirmation, keys } = writer(hub.client)
  const command = communityCommand('community.submitPost', imageInput)
  const source = preparation(command)

  assert.equal((await confirmation.confirm(source)).status, 'saved')
  assert.equal((await confirmation.confirm(source)).status, 'saved')
  // 页面重试时手里只有解析出的那条命令（`draft.attempt.command`），也要命中同一句柄。
  assert.equal((await confirmation.confirm(command)).status, 'saved')

  assert.equal(hub.prepared.length, 1, '重复确认不能再准备一次')
  assert.equal(hub.confirmed.length, 3)
  assert.equal(hub.confirmed[1], hub.confirmed[0])
  assert.equal(hub.confirmed[2], hub.confirmed[0])
  assert.equal(keys(), 1)
  confirmation.dispose()
})

test('纯文字发帖不走准备分支，直接准备并发送', async () => {
  const hub = stubClient()
  const { confirmation } = writer(hub.client)

  const outcome = await confirmation.confirm(communityCommand('community.submitPost', text))

  assert.equal(outcome.status, 'saved')
  assert.equal(hub.prepared.length, 1)
  assert.deepEqual(sentImages(hub.prepared), [])
  assert.equal(hub.confirmed.length, 1)
  confirmation.dispose()
})

function mediaDraft(result: Awaited<ReturnType<CommunityMediaDraft['confirmUpload']>>): CommunityMediaDraft {
  return {
    getSnapshot: () => ({ images: [{ status: 'ready' }], remaining: 4, uploadedCount: 1, status: 'idle' }),
    subscribe: () => () => {},
    markIssue: () => false,
    confirmUpload: async () => result,
  } as unknown as CommunityMediaDraft
}

function draft(): AuthorDraft {
  const value = createAuthorDraft('draft-1')
  value.text.category = 'networkExperience'
  value.text.title = '标题'
  value.text.body = '正文'
  value.owner = 'user-1'
  return value
}

function submission(client: HubCommunityClient, retain: (value: AuthorDraft) => void = () => {}) {
  return createAuthorDraftSubmission({
    identity,
    author: { draftStatus: async () => ({ post: null }), myPost: async () => published } as never,
    confirmation: createHubCommunityWriter({ identity, client, gate: createIdentityGate(identity), createActionKey: () => 'action-1' })(() => {}),
    retain,
  })
}

test('带图片发帖经页面提交真正发出 POST 并落地记录', async () => {
  const hub = stubClient()
  const target = draft()
  target.images = mediaDraft({ status: 'ready', imageIds: ['img-1'] })

  assert.equal(await submission(hub.client).submit(target), '')

  assert.equal(hub.prepared.length, 1, '带图片发帖必须发出请求')
  assert.deepEqual(sentImages(hub.prepared), ['img-1'])
  assert.equal(hub.confirmed.length, 1)
  assert.deepEqual(target.post, published)
  assert.equal(target.attempt, undefined)
})

test('页面确认时图片上传被取消：结论为空，草稿不落地也不发请求', async () => {
  const hub = stubClient()
  const target = draft()
  target.images = mediaDraft({ status: 'cancelled' })
  const retained: AuthorDraft[] = []

  assert.equal(await submission(hub.client, value => retained.push(value)).submit(target), '')

  assert.equal(hub.prepared.length, 0)
  assert.equal(hub.confirmed.length, 0)
  assert.equal(target.post, undefined)
  assert.equal(target.attempt, undefined)
  assert.deepEqual(retained, [target])
})

test('页面确认时图片未全部上传：给出可操作的文案，草稿保留', async () => {
  const hub = stubClient()
  const target = draft()
  target.images = mediaDraft({ status: 'failed', localImageIds: [] })

  const message = await submission(hub.client).submit(target)

  assert.equal(message, '图片未全部上传。请重试失败的图片，或移除后重新确认。')
  assert.notEqual(message, unresolvedMessage)
  assert.equal(hub.prepared.length, 0)
  assert.equal(target.post, undefined)
  assert.equal(target.attempt, undefined)
})
