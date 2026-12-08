import type { CommunitySession, CommunitySessionPort } from '../../src/features/community/hub-r7-session.ts'
import type { PostSubmissionInput, WriteCommand, WritePreparation } from '../../src/features/community/write.ts'
import type { HubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubR7Community } from '../../src/features/community/hub-r7-client.ts'
import { createHubCommunityWriter } from '../../src/features/community/hub-write.ts'
import { communityCommand } from '../../src/features/community/write.ts'
import { createIdentityGate } from '../../src/features/identity/gate.ts'

// 带图片发帖的真实链路：真实 R7 客户端 + 真实写入器，只有会话端口是合成替身。
// 这里断言的是「真的发出了 POST /community/posts」，以及重试沿用的仍是原动作键。

const origin = 'https://hub.example.test'
const base = `${origin}/api/v1/apps/precision-speed`
const root = `${base}/precision-speed/community`
const time = 1800000000000
const alice = '11111111-1111-4111-8111-111111111111'
const headers = { 'Content-Type': 'application/json', 'X-Request-Id': 'synthetic', 'Cache-Control': 'no-store' }
const published = { postId: 'p1', revision: 1, submittedAtMs: time, state: 'published', publishedAtMs: time }
const imageIds = ['img-1', 'img-2']

const text: PostSubmissionInput = {
  draftId: 'draft-1',
  category: 'networkExperience',
  title: '标题',
  body: '正文',
  imageIds: [],
}
const imageInput: PostSubmissionInput = { ...text, imageIds }

const identity = {
  currentAccount: () => alice,
  currentSession: () => ({ status: 'valid' as const, identity: { nickname: '合成甲', canModerate: false } }),
  getSnapshot: () => ({ session: { status: 'valid' as const, identity: { nickname: '合成甲', canModerate: false } }, prompt: null }),
  ensureSession: async () => ({ status: 'ready' as const, credential: { sessionToken: 'hub:1:alice', expiresAtMs: Number.MAX_SAFE_INTEGER } }),
  refreshSession: async () => ({ status: 'valid' as const, identity: { nickname: '合成甲', canModerate: false } }),
  currentCredential: () => ({ sessionToken: 'hub:1:alice', expiresAtMs: Number.MAX_SAFE_INTEGER }),
  invalidateSession: () => {},
  cancelLogin: () => {},
  login: async () => {},
  context: () => ({ nickname: '合成甲', canModerate: false }),
  subscribe: () => () => {},
  dispose: () => {},
} as unknown as HubCommunityIdentity

const response = (status: number, body: unknown): HubHttpResponse => ({ status, headers, body })

function fixture() {
  const session: CommunitySession = { kind: 'member', generation: 1, userId: alice }
  const requests: HubHttpRequest[] = []
  const queue: Array<HubHttpResponse | Error> = []
  const port: CommunitySessionPort = {
    appBase: base,
    environment: 'test',
    current: () => session,
    onChange: () => () => {},
    requestOnce: (_session, request) => {
      requests.push(request)
      const next = queue.shift()
      assert.ok(next, `unexpected ${request.method} ${request.url}`)
      return {
        result: next instanceof Error ? Promise.reject(next) : Promise.resolve(next),
        cancel: () => {},
      }
    },
  }
  const client = createHubR7Community({ origin, app: 'precision-speed', environment: 'test', session: port, now: () => time })
  return { client, requests, queue }
}

function writer(client: ReturnType<typeof fixture>['client']) {
  // 写入器与 R7 客户端共用同一时钟：动作键的时间戳落在客户端的动作窗口内。
  return createHubCommunityWriter({
    identity,
    client,
    gate: createIdentityGate(identity),
    createActionKey: () => 'action-image-1',
  }, () => time)(() => {})
}

function preparation(): WritePreparation<'community.submitPost'> {
  return { op: 'community.submitPost', prepare: async () => communityCommand('community.submitPost', imageInput) }
}

function key(request: HubHttpRequest | undefined): string | undefined {
  return (request?.headers as Record<string, string> | undefined)?.['Idempotency-Key']
}

test('带图片的首次确认真的发出 POST /community/posts', async () => {
  const f = fixture()
  f.queue.push(response(201, published))

  const outcome = await writer(f.client).confirm(preparation())

  assert.equal(outcome.status, 'saved')
  assert.deepEqual(outcome.status === 'saved' && outcome.data, published)
  assert.equal(f.requests.length, 1, '确认必须真的发出请求')
  const [request] = f.requests
  assert.equal(request?.method, 'POST')
  assert.equal(request?.url, `${root}/posts`)
  assert.equal(key(request), 'action-image-1')
  assert.deepEqual((request?.body as { imageIds?: readonly string[] }).imageIds, imageIds)
})

test('同一准备对象再次确认命中已结算的句柄，不再发第二个请求', async () => {
  const f = fixture()
  f.queue.push(response(201, published))
  const confirmation = writer(f.client)
  const source = preparation()

  assert.equal((await confirmation.confirm(source)).status, 'saved')
  assert.equal((await confirmation.confirm(source)).status, 'saved')

  assert.equal(f.requests.length, 1)
})

test('结果未知时重试沿用原动作键，而不是换键补发', async () => {
  const f = fixture()
  const confirmation = writer(f.client)
  // 页面就是这样拿到命令的：准备闭包把解析出的命令交给 `authorize`，再登记进 `draft.attempt`。
  let resolved: WriteCommand<'community.submitPost'> | undefined
  const source: WritePreparation<'community.submitPost'> = {
    op: 'community.submitPost',
    prepare: async () => (resolved = communityCommand('community.submitPost', imageInput)),
  }

  f.queue.push(new Error('synthetic network failure'))
  const first = await confirmation.confirm(source)
  assert.equal(first.status, 'failed')
  assert.equal(f.requests.length, 1)
  assert.ok(resolved)
  const attempted = f.requests[0]

  // 重试时页面手里只有 `draft.attempt.command`，与准备对象共用同一句柄与同一动作键。
  f.queue.push(response(201, published))
  const retried = await confirmation.confirm(resolved)

  assert.equal(retried.status, 'saved')
  assert.equal(f.requests.length, 2)
  assert.equal(key(f.requests[1]), key(attempted))
  assert.deepEqual(f.requests[1]?.body, f.requests[0]?.body)
})
