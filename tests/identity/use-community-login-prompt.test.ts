import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentityFailure, IdentityPrompt, IdentitySnapshot, IdentityState, IdentitySurface } from '../../src/features/identity/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authFailureMessage } from '../../src/features/identity/copy.ts'
import { createIdentityGate } from '../../src/features/identity/gate.ts'
import { communityPromptOf, useCommunityLoginPrompt } from '../../src/features/identity/use-community-login-prompt.ts'

const credential: IdentityCredential = { sessionToken: 'hub:1:member', expiresAtMs: Number.MAX_SAFE_INTEGER }
const validSession: IdentityState = { status: 'valid', identity: { nickname: '成员', canModerate: false } }

/**
 * 与 Hub 身份同形的合成身份面：`ensureSession` 把提示写进快照并广播，
 * `login` 完成后结算 `confirm-again` 并清空提示。
 *
 * 页面只能从 `snapshot.prompt` 看到提示，这正是「点击无反应」的复现条件：
 * 不订阅身份面的页面拿不到任何信号，而写入器的 `confirm` 不参与 `guardOperation`。
 */
function supervisedIdentity(options: { loginError?: IdentityFailure } = {}) {
  let prompt: IdentityPrompt | null = null
  let session: IdentityState = { status: 'guest' }
  let access: IdentityCredential | null = null
  let pending: ((result: EnsureSessionResult) => void) | undefined
  const listeners = new Set<(snapshot: IdentitySnapshot) => void>()
  const calls = { ensureSession: [] as IdentityAction[], login: 0, cancelLogin: 0, currentCredential: 0 }

  function publish() {
    const snapshot: IdentitySnapshot = { session, prompt }
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  function settle(result: EnsureSessionResult) {
    const resolve = pending
    pending = undefined
    if (result.status !== 'failed') {
      prompt = null
    }
    resolve?.(result)
    publish()
  }

  const surface: IdentitySurface = {
    ensureSession(action) {
      calls.ensureSession.push(action)
      if (access) {
        return Promise.resolve({ status: 'ready', credential: access })
      }
      return new Promise<EnsureSessionResult>((resolve) => {
        pending = resolve
        prompt = { status: 'prompt', action, description: `${action} 登录说明` }
        publish()
      })
    },
    currentSession: () => session,
    currentCredential() {
      calls.currentCredential++
      return access
    },
    refreshSession: () => Promise.resolve(session),
    invalidateSession() {},
    getSnapshot: () => ({ session, prompt }),
    subscribe(listener) {
      listeners.add(listener)
      listener({ session, prompt })
      return () => listeners.delete(listener)
    },
    async login() {
      calls.login++
      const current = prompt
      if (!current || current.status === 'logging-in') {
        return
      }
      prompt = { status: 'logging-in', action: current.action, description: current.description }
      publish()
      if (options.loginError) {
        const error = options.loginError
        prompt = { status: 'failed', action: current.action, description: current.description, error }
        settle({ status: 'failed', error })
        return
      }
      access = credential
      session = validSession
      settle({ status: 'confirm-again' })
    },
    cancelLogin() {
      calls.cancelLogin++
      settle({ status: 'cancelled' })
    },
  }

  return {
    surface,
    calls,
    /** 模拟已有会话：读动作与写动作都不再弹提示。 */
    signIn() {
      access = credential
      session = validSession
      publish()
    },
  }
}

/** 页面看到的值：不经过 `assert.equal` 的断言收窄，避免后续读取被推成 `never`。 */
function shown(page: ReturnType<typeof useCommunityLoginPrompt>): IdentityPrompt | null {
  return page.prompt.value
}

test('无会话点回复：提示落在身份面，页面订阅后立即上屏', async () => {
  const identity = supervisedIdentity()
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)
  assert.equal(shown(page), null, '初始没有提示')

  const access = gate.guardOperation('community.reply')
  assert.deepEqual(identity.surface.getSnapshot().prompt, {
    status: 'prompt',
    action: 'reply',
    description: 'reply 登录说明',
  }, '身份面是提示的唯一权威')
  assert.deepEqual(shown(page), identity.surface.getSnapshot().prompt, '页面直接订阅身份面即可拿到提示')
  assert.equal(shown(page)?.status, 'prompt')

  // 页面上的「稍后」交回身份面；这里收回提示，让 gate 结算。
  page.cancelLogin()
  assert.equal(shown(page), null, '取消后提示从页面上消失')
  assert.deepEqual(await access, { status: 'cancelled' })
  page.dispose()
})

test('点登录：login 落到身份面，登录完成后原动作自动继续，不需再点一次', async () => {
  const identity = supervisedIdentity()
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)

  let continued = 0
  const running = gate.executeOperation('community.reply', async (current) => {
    continued++
    assert.equal(current?.sessionToken, credential.sessionToken)
    return 'reply-opened'
  })
  assert.equal(identity.calls.ensureSession.length, 1)
  assert.equal(shown(page)?.status, 'prompt')

  page.login()
  await Promise.resolve()
  assert.equal(identity.calls.login, 1, '页面点击登录必须调用身份面的 login')

  const outcome = await running
  assert.equal(outcome.status, 'ready', '登录完成后 gate 自己继续原动作')
  assert.equal(outcome.status === 'ready' && outcome.value, 'reply-opened')
  assert.equal(continued, 1, '原动作只执行一次，不需要用户二次点击')
  assert.equal(shown(page), null, '登录完成后提示关闭')
  assert.equal(identity.calls.ensureSession.length, 1, '不重复弹提示')
  page.dispose()
})

test('已有会话点回复：不弹提示，直接进入原动作', async () => {
  const identity = supervisedIdentity()
  identity.signIn()
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)

  const outcome = await gate.guardOperation('community.reply')
  assert.equal(outcome.status, 'ready')
  assert.equal(shown(page), null, '有会话时不得弹出登录提示')
  assert.deepEqual(identity.calls.ensureSession, [], '不弹提示')
  assert.equal(identity.calls.currentCredential, 1, '只读一次同步投影')
  page.dispose()
})

test('登录失败：页面拿到失败提示，gate 报出同一失败且不执行原动作', async () => {
  const identity = supervisedIdentity({ loginError: { code: 'UNAVAILABLE', retryable: true } })
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)

  let ran = 0
  const running = gate.executeOperation('community.report', async () => {
    ran++
    return 'reported'
  })
  assert.equal(shown(page)?.action, 'report', '举报入口给出的是举报提示')

  page.login()
  const outcome = await running
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.status === 'failed' && outcome.message, authFailureMessage({ code: 'UNAVAILABLE', retryable: true }))
  assert.equal(shown(page)?.status, 'failed', '失败提示也由身份面给出')
  assert.equal(ran, 0, '没有会话不得执行原动作')
  page.dispose()
})

test('卸载：本页触发的提示随页面一起收回，不滞留到下一个订阅者', async () => {
  const identity = supervisedIdentity()
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)

  const opening = gate.guardOperation('community.publishPost')
  assert.equal(shown(page)?.action, 'publish-post')

  // 卸载：提示属于本页触发的动作，不收回就会留在身份面，被下一个订阅者画出来。
  page.dispose()
  assert.equal(identity.calls.cancelLogin, 1, '卸载时取消本页的登录提示')
  assert.equal(identity.surface.getSnapshot().prompt, null, '身份面不残留本页的提示')
  assert.deepEqual(await opening, { status: 'cancelled' }, '取消后原动作不再执行')

  // 随后打开的页面（例如详情页）订阅到的是干净快照，看不到上一条提示。
  const next = useCommunityLoginPrompt(identity.surface)
  assert.equal(shown(next), null, '下个订阅者拿不到别人触发的提示')
  next.dispose()
})

test('卸载：登录完成后提示已清，不得把已续跑的原动作记成取消', async () => {
  const identity = supervisedIdentity()
  const gate = createIdentityGate(identity.surface)
  const page = useCommunityLoginPrompt(identity.surface)

  const running = gate.executeOperation('community.reply', async () => 'reply-opened')
  page.login()
  const outcome = await running
  assert.equal(outcome.status, 'ready', '登录完成后 gate 继续原动作')
  assert.equal(outcome.status === 'ready' && outcome.value, 'reply-opened')
  assert.equal(shown(page), null, '`settlePending()` 先清提示再广播，页面快照里已是 null')

  page.dispose()
  assert.equal(identity.calls.cancelLogin, 0, '登录完成的卸载不得再取消登录')
})

test('其它动作的提示不画在社区页上', () => {
  const moderate: IdentityPrompt = { status: 'prompt', action: 'moderate', description: '维护' }
  assert.equal(communityPromptOf({ session: { status: 'guest' }, prompt: moderate }), null)
  assert.equal(communityPromptOf({ session: { status: 'guest' }, prompt: null }), null)
  for (const action of ['publish-post', 'reply', 'delete-community-content', 'report'] as const) {
    const prompt: IdentityPrompt = { status: 'prompt', action, description: action }
    assert.equal(communityPromptOf({ session: { status: 'guest' }, prompt }), prompt, `${action} 属于社区入口`)
  }
})
