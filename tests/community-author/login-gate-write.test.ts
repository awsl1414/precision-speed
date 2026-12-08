import type { HubCommunityClient } from '../../src/features/community/hub-r7-client.ts'
import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentitySnapshot, IdentityState, IdentitySurface } from '../../src/features/identity/contracts.ts'
import type { HubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCommunityWriter } from '../../src/features/community/hub-write.ts'
import { createIdentityGate } from '../../src/features/identity/gate.ts'

const credential: IdentityCredential = { sessionToken: 'hub:1:member', expiresAtMs: Number.MAX_SAFE_INTEGER }
const validSession: IdentityState = { status: 'valid', identity: { nickname: null, canModerate: false } }

/**
 * 写入器 + 单一入口的合成装配：客户端只记录 prepare/confirm 的调用，
 * 用来断言「未登录不发写请求」与「登录后自动继续，只发一次」。
 */
function harness(options: { signedIn?: boolean, answer?: () => Promise<EnsureSessionResult> } = {}) {
  let access: IdentityCredential | null = options.signedIn ? credential : null
  let session: IdentityState = options.signedIn ? validSession : { status: 'guest' }
  let prompt: IdentitySnapshot['prompt'] = null
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const calls = { ensureSession: [] as IdentityAction[], prepare: 0, confirm: 0, busy: [] as boolean[] }
  const snapshot = (): IdentitySnapshot => ({ session, prompt })
  function publish() {
    const current = snapshot()
    for (const listener of [...listeners]) {
      listener(current)
    }
  }
  const surface: IdentitySurface = {
    ensureSession(action) {
      calls.ensureSession.push(action)
      // 与 Hub 身份一致：提示写进身份面并广播，页面从那里上屏，写入器收不到。
      prompt = { status: 'prompt', action, description: '使用微信登录' }
      publish()
      return options.answer ? options.answer() : Promise.resolve({ status: 'cancelled' })
    },
    currentSession: () => session,
    currentCredential: () => access,
    currentAccount: () => 'member-1',
    refreshSession: () => Promise.resolve(session),
    invalidateSession() {},
    getSnapshot: snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    login: () => Promise.resolve(),
    cancelLogin: () => {},
  }
  const client = {
    prepareReply() {
      calls.prepare++
      return { ok: true, value: { handle: 'h1' } }
    },
    prepareFirstPost() {
      calls.prepare++
      return { ok: true, value: { handle: 'h2' } }
    },
    confirm() {
      calls.confirm++
      return {
        result: Promise.resolve({
          attribution: 'confirmed' as const,
          receipt: { reply: { replyId: 'r1', nickname: '成员', body: '回复', publishedAtMs: 1, mine: true as const }, replyCount: 1 },
        }),
        cancel() {},
      }
    },
  }
  const identity = {
    ...surface,
    context: () => undefined,
    dispose() {},
  } as unknown as HubCommunityIdentity & IdentitySurface
  const writer = createHubCommunityWriter({
    identity,
    gate: createIdentityGate(surface),
    client: client as unknown as HubCommunityClient,
    createActionKey: () => 'key-1',
  })
  return {
    calls,
    surface,
    confirmation: writer(state => calls.busy.push(state.busy)),
    /** 模拟用户在登录弹层里完成登录：会话与凭据到位后才允许原动作继续。 */
    signedIn() {
      access = credential
      session = validSession
      prompt = null
      publish()
    },
  }
}

const replyInput = { op: 'community.createReply' as const, input: { postId: 'p1', body: '回复' } }
const deleteInput = { op: 'community.deletePost' as const, input: { postId: 'p1', expectedRevision: 1 } }
const publishInput = { op: 'community.submitPost' as const, input: { draftId: 'd1', category: 'networkExperience' as const, title: '题', body: '正文', imageIds: [] } }

test('已登录写操作直接发出：不弹登录，不发额外请求', async () => {
  const h = harness({ signedIn: true })
  const outcome = await h.confirmation.confirm(replyInput)
  assert.equal(outcome.status, 'saved')
  assert.deepEqual(h.calls.ensureSession, [], '已登录不应再走登录校验')
  assert.equal(h.calls.prepare, 1)
  assert.equal(h.calls.confirm, 1)
})

test('未登录写操作先弹登录，登录完成后自动继续，只发一次写请求', async () => {
  const { promise, resolve } = Promise.withResolvers<EnsureSessionResult>()
  const h = harness({ answer: () => promise })
  const pending = h.confirmation.confirm(publishInput)
  await Promise.resolve()
  assert.deepEqual(h.calls.ensureSession, ['publish-post'], '发帖按动作键弹登录')
  assert.equal(h.calls.prepare, 0, '登录完成前不得准备写请求')
  assert.equal(h.calls.confirm, 0, '登录完成前不得发送写请求')
  assert.deepEqual(
    h.surface.getSnapshot().prompt,
    { status: 'prompt', action: 'publish-post', description: '使用微信登录' },
    '提示由身份面给出，页面订阅它即可上屏',
  )
  assert.deepEqual(h.calls.busy, [], '登录提示不得把操作面标成提交中')

  h.signedIn()
  resolve({ status: 'confirm-again' })
  const outcome = await pending
  assert.equal(outcome.status, 'saved', '登录成功后自动继续原动作')
  assert.equal(h.calls.prepare, 1)
  assert.equal(h.calls.confirm, 1, '只发一次，不需要用户再点一次')
  assert.deepEqual(h.calls.busy, [true, false], '只有真正提交才占用操作面')
})

test('未登录点删除：弹登录并用删除动作键，未登录时不发写请求', async () => {
  const h = harness({ answer: () => Promise.resolve({ status: 'cancelled' }) })
  const outcome = await h.confirmation.confirm(deleteInput)
  assert.equal(outcome.status, 'cancelled')
  assert.deepEqual(h.calls.ensureSession, ['delete-community-content'])
  assert.equal(h.calls.prepare, 0)
  assert.equal(h.calls.confirm, 0)
})

test('取消登录不执行原动作', async () => {
  const h = harness({ answer: () => Promise.resolve({ status: 'cancelled' }) })
  const outcome = await h.confirmation.confirm(replyInput)
  assert.equal(outcome.status, 'cancelled')
  assert.equal(h.calls.confirm, 0)
  assert.deepEqual(h.calls.busy, [], '取消后不得残留提交占用')
})

test('网络失败无法核验登录时按不可用失败，不发写请求', async () => {
  const error: IdentityFailure = { code: 'UNAVAILABLE', retryable: true }
  const h = harness({ answer: () => Promise.resolve({ status: 'failed', error }) })
  const outcome = await h.confirmation.confirm(replyInput)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.status === 'failed' && outcome.message, '暂时无法核验登录状态，请稍后重试。')
  assert.equal(h.calls.confirm, 0)
})

test('会话过期按「登录已失效」失败，不说成网络失败', async () => {
  const error: IdentityFailure = { code: 'AUTH_REQUIRED', retryable: false }
  const h = harness({ answer: () => Promise.resolve({ status: 'failed', error }) })
  const outcome = await h.confirmation.confirm(replyInput)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.status === 'failed' && outcome.message, '登录已失效，请重新登录。')
  assert.equal(h.calls.confirm, 0)
})
