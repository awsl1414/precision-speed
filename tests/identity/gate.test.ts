import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentitySnapshot, IdentityState, IdentitySurface } from '../../src/features/identity/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClosedIdentity } from '../../src/features/identity/closed.ts'
import { authFailureMessage, loginRequirementMessage } from '../../src/features/identity/copy.ts'
import { actionRequiresAuth, createIdentityGate, declareAction } from '../../src/features/identity/gate.ts'

const credential: IdentityCredential = { sessionToken: 'hub:2:member', expiresAtMs: Number.MAX_SAFE_INTEGER }

interface Access {
  credential: IdentityCredential | null
  session: IdentityState
}

/**
 * 合成身份面：只实现 gate 会用到的读写，并记录调用次数。
 * `answer` 决定 `ensureSession` 如何结算，用来模拟登录成功、取消、失败与并发。
 */
function fakeIdentity(options: { access?: Access, answer?: () => Promise<EnsureSessionResult> } = {}) {
  const calls = { ensureSession: [] as IdentityAction[], currentCredential: 0, refreshSession: 0, login: 0, requests: 0 }
  let access = options.access ?? { credential: null, session: { status: 'guest' } }
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const surface: IdentitySurface = {
    ensureSession(action) {
      calls.ensureSession.push(action)
      calls.requests++
      return options.answer ? options.answer() : Promise.resolve({ status: 'cancelled' })
    },
    currentSession: () => access.session,
    currentCredential() {
      calls.currentCredential++
      return access.credential
    },
    refreshSession() {
      calls.refreshSession++
      return Promise.resolve(access.session)
    },
    invalidateSession() {},
    getSnapshot: () => ({ session: access.session, prompt: null }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    login() {
      calls.login++
      return Promise.resolve()
    },
    cancelLogin() {},
  }
  return {
    surface,
    calls,
    setAccess(next: Access) {
      access = next
      for (const listener of [...listeners]) {
        listener({ session: next.session, prompt: null })
      }
    },
    signedIn: { credential, session: { status: 'valid', identity: { nickname: null, canModerate: false } } as IdentityState } satisfies Access,
  }
}

test('动作目录：读不需要登录，写需要登录，需要登录的动作都带提示动作键', () => {
  assert.equal(actionRequiresAuth('community.browse'), false)
  assert.equal(actionRequiresAuth('community.viewPost'), false)
  assert.equal(actionRequiresAuth('community.publishPost'), true)
  assert.equal(actionRequiresAuth('community.reply'), true)
  assert.equal(actionRequiresAuth('community.delete'), true)
  assert.equal(actionRequiresAuth('community.report'), true)

  const reply = declareAction('community.reply')
  assert.equal(reply.requiresAuth, true)
  assert.equal(reply.prompt, 'reply')
  assert.equal(reply.label, '回复')

  const browse = declareAction('community.browse')
  assert.equal(browse.requiresAuth, false)
  assert.equal(browse.prompt, undefined, '读动作没有登录提示')
  assert.deepEqual(declareAction('community.viewPost', { postId: 'p1' }).input, { postId: 'p1' })
  assert.equal(declareAction('community.viewPost').input, undefined, '不带输入时不补空字段')
})

test('读动作直接执行：不读会话、不弹登录、不发请求', async () => {
  const fake = fakeIdentity()
  const gate = createIdentityGate(fake.surface)
  let ran = 0
  const outcome = await gate.execute(declareAction('community.viewPost'), async () => {
    ran++
    return 'post'
  })
  assert.deepEqual(outcome, { status: 'ready', value: 'post', credential: null })
  assert.equal(ran, 1)
  assert.equal(fake.calls.currentCredential, 0)
  assert.deepEqual(fake.calls.ensureSession, [])
  assert.equal(fake.calls.requests, 0)
})

test('已登录直接执行：不调 ensureSession，零额外请求', async () => {
  const fake = fakeIdentity()
  fake.setAccess(fake.signedIn)
  const gate = createIdentityGate(fake.surface)
  const seen: IdentityCredential[] = []
  const outcome = await gate.execute(declareAction('community.publishPost'), async (current) => {
    seen.push(current!)
    return 'written'
  })
  assert.equal(outcome.status, 'ready')
  assert.equal(outcome.status === 'ready' && outcome.value, 'written')
  assert.deepEqual(seen, [credential])
  assert.deepEqual(fake.calls.ensureSession, [], '已登录不应再走登录校验')
  assert.equal(fake.calls.requests, 0, '已登录路径不得新增网络请求')
})

test('未登录弹登录，登录成功后自动继续原动作', async () => {
  const fake = fakeIdentity()
  const ran: (IdentityCredential | null)[] = []
  let prompted = 0
  const answer = Promise.withResolvers<EnsureSessionResult>()
  const gated = createIdentityGate({
    ...fake.surface,
    ensureSession(action: IdentityAction) {
      fake.calls.ensureSession.push(action)
      prompted++
      return answer.promise
    },
  } satisfies IdentitySurface)
  const pending = gated.execute(declareAction('community.reply'), async (current) => {
    ran.push(current)
    return 'sent'
  })
  assert.equal(prompted, 1)
  assert.deepEqual(ran, [], '登录完成前不得执行原动作')
  // 登录成功：ensureSession 按既有契约返回 `confirm-again`，gate 据此继续原动作。
  fake.setAccess(fake.signedIn)
  answer.resolve({ status: 'confirm-again' })
  const outcome = await pending
  assert.equal(outcome.status, 'ready')
  assert.equal(outcome.status === 'ready' && outcome.value, 'sent')
  assert.deepEqual(ran, [credential])
  assert.equal(prompted, 1, '一次登录只弹一次')
  assert.deepEqual(fake.calls.ensureSession, ['reply'])
  assert.equal(gated.declare('community.reply').prompt, 'reply')
})

test('取消登录不执行原动作', async () => {
  const fake = fakeIdentity({ answer: () => Promise.resolve({ status: 'cancelled' }) })
  const gate = createIdentityGate(fake.surface)
  let ran = 0
  const outcome = await gate.execute(declareAction('community.publishPost'), async () => {
    ran++
  })
  assert.deepEqual(outcome, { status: 'cancelled' })
  assert.equal(ran, 0)
})

test('并发确认返回 busy 并给出提示，不执行原动作', async () => {
  const fake = fakeIdentity({ answer: () => Promise.resolve({ status: 'busy' }) })
  const gate = createIdentityGate(fake.surface)
  let ran = 0
  const outcome = await gate.execute(declareAction('community.delete'), async () => {
    ran++
  })
  assert.equal(outcome.status, 'busy')
  assert.equal(outcome.status === 'busy' && outcome.message, '另一项操作正在确认，请稍后重试。')
  assert.equal(ran, 0)
})

test('会话过期与网络失败两种说法不混用', async () => {
  const expired: IdentityFailure = { code: 'AUTH_REQUIRED', retryable: false }
  const unavailable: IdentityFailure = { code: 'UNAVAILABLE', retryable: true }
  const expiredGate = createIdentityGate(fakeIdentity({ answer: () => Promise.resolve({ status: 'failed', error: expired }) }).surface)
  const expiredOutcome = await expiredGate.guardOperation('community.report')
  assert.equal(expiredOutcome.status, 'failed')
  assert.equal(expiredOutcome.status === 'failed' && expiredOutcome.message, '登录已失效，请重新登录。')

  const brokenGate = createIdentityGate(fakeIdentity({ answer: () => Promise.resolve({ status: 'failed', error: unavailable }) }).surface)
  const brokenOutcome = await brokenGate.guardOperation('community.report')
  assert.equal(brokenOutcome.status, 'failed')
  assert.equal(brokenOutcome.status === 'failed' && brokenOutcome.message, '暂时无法核验登录状态，请稍后重试。')
  assert.notEqual(authFailureMessage(expired), authFailureMessage(unavailable))
})

test('登录成功后仍拿不到凭据时按会话过期拒绝，不执行原动作', async () => {
  const fake = fakeIdentity({ answer: () => Promise.resolve({ status: 'confirm-again' }) })
  const gate = createIdentityGate(fake.surface)
  let ran = 0
  const outcome = await gate.execute(declareAction('community.publishPost'), async () => {
    ran++
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.status === 'failed' && outcome.error.code, 'AUTH_REQUIRED')
  assert.equal(ran, 0)
})

test('闭锁身份：写入口按无法核验失败且不执行，读入口照常', async () => {
  const gate = createIdentityGate(createClosedIdentity())
  let wrote = 0
  const write = await gate.executeOperation('community.publishPost', async () => {
    wrote++
  })
  assert.equal(write.status, 'failed')
  assert.equal(write.status === 'failed' && write.message, '暂时无法核验登录状态，请稍后重试。')
  assert.equal(wrote, 0)

  const read = await gate.executeOperation('community.browse', async () => 'feed')
  assert.equal(read.status, 'ready')
  assert.equal(read.status === 'ready' && read.value, 'feed')
})

test('入口 guard：不需要登录的动作恒为 ready，不读会话', async () => {
  const fake = fakeIdentity()
  const gate = createIdentityGate(fake.surface)
  const outcome = await gate.guardOperation('community.viewPost')
  assert.equal(outcome.status, 'ready')
  assert.equal(fake.calls.currentCredential, 0)
  assert.deepEqual(fake.calls.ensureSession, [])
})

test('三种登录提示的说法来自同一处，且互不相同', () => {
  const need = loginRequirementMessage('发帖')
  assert.equal(need, '需要登录后才能发帖。')
  const expired = authFailureMessage({ code: 'AUTH_REQUIRED', retryable: false })
  const unavailable = authFailureMessage({ code: 'UNAVAILABLE', retryable: true })
  assert.equal(expired, '登录已失效，请重新登录。')
  assert.equal(unavailable, '暂时无法核验登录状态，请稍后重试。')
  assert.equal(new Set([need, expired, unavailable]).size, 3)
})
