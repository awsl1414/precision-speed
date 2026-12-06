import type { IdentityAction, IdentityPrompt, IdentitySnapshot } from '../../src/features/identity/contracts.ts'
import type { HubSessionSnapshot } from '../../src/platform/hub/community-port.ts'
import type { HubLoginResult, HubSessionClient } from '../../src/platform/hub/index.ts'
import type { HubResult } from '../../src/platform/hub/protocol.ts'
import type { HubTask } from '../../src/platform/hub/transport.ts'
import type { HubCommunityAssembly } from '../../src/platform/wechat/hub-trusted.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCommunityIdentity } from '../../src/features/identity/hub-identity.ts'
import { useCommunityLoginPrompt } from '../../src/features/identity/use-community-login-prompt.ts'

/*
 * 登录提示的生命周期只有 `hub-identity.ts` 一个权威实现，但页面级的合成身份面（见
 * `use-community-login-prompt.test.ts`）复述了它的结算顺序。这个文件直接跑真实实现，
 * 锁住「失败态提示必须能被用户关掉」：失败分支结算在途确认后 `prompt` 仍停在 `failed`，
 * 而 `IdentityLogin` 在失败态只给一个「返回」按钮，它走的就是 `cancelLogin()`。
 */

const guest: HubSessionSnapshot = { generation: 0, kind: 'guest' }
const signedIn: HubResult<HubLoginResult> = { ok: true, value: { kind: 'signed-in', user: { userId: 'aabbccdd-1234-4321-a123-000000000001' } } }
const transportFailure: HubResult<HubLoginResult> = { ok: false, error: { kind: 'transport' } }

/**
 * 真实 `createHubCommunityIdentity` + 合成装配。
 *
 * 只替身「登录从哪来」和会话端口：游客快照下身份面不读 `me/context`，也不需要 R7 客户端。
 */
function hubIdentity(options: { login: () => HubTask<HubResult<HubLoginResult>> }) {
  const published: (IdentityPrompt | null)[] = []
  const calls = { loginFromIntent: 0, taskCancel: 0, invalidate: 0 }

  const login: HubSessionClient = {
    community: {
      appBase: 'https://hub.example.invalid/api/v1/apps/app',
      environment: 'fixture',
      current: () => guest,
      onChange: () => () => {},
      requestOnce: () => ({ result: Promise.reject(new Error('unused')), cancel: () => {} }),
    },
    loginFromIntent() {
      calls.loginFromIntent++
      const task = options.login()
      return {
        result: task.result,
        cancel: () => {
          calls.taskCancel++
          task.cancel()
        },
      }
    },
    confirmIdentity: () => ({ ok: false, error: { kind: 'identity-mismatch' } }),
    getMe: () => ({ result: Promise.reject(new Error('unused')), cancel: () => {} }),
    revokeCurrent: () => ({ result: Promise.resolve({ ok: true, value: undefined }), cancel: () => {} }),
    invalidate: () => { calls.invalidate++ },
    results: undefined,
    confirmGuest: () => false,
  }

  const identity = createHubCommunityIdentity({
    login,
    // 游客快照下不会读上下文；给出一个不可用出口，避免用例里意外发出请求。
    client: { context: () => ({ result: Promise.reject(new Error('unused')), cancel: () => {} }) },
  } as unknown as HubCommunityAssembly)

  identity.subscribe((snapshot: IdentitySnapshot) => published.push(snapshot.prompt))
  return { identity, calls, published }
}

function start(identity: ReturnType<typeof hubIdentity>['identity'], action: IdentityAction = 'publish-post') {
  return identity.ensureSession(action)
}

test('登录失败后提示停在 failed，cancelLogin() 关掉它并让用户能重新发起', async () => {
  const h = hubIdentity({ login: () => ({ result: Promise.resolve(transportFailure), cancel: () => {} }) })
  const pending = start(h.identity)
  assert.equal(h.identity.getSnapshot().prompt?.status, 'prompt')

  await h.identity.login()
  assert.equal(h.identity.getSnapshot().prompt?.status, 'failed', '失败提示留在身份面，供用户重试')
  assert.deepEqual(await pending, { status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } })
  const beforeCancel = h.published.length

  // 修复前这里是空操作：`pending` 已经在上面的失败分支结算掉，`cancelLogin()` 什么都不做，
  // 失败提示永不清除；`IdentityLogin` 失败态只给「返回」，用户卡在关不掉的弹层上。
  h.identity.cancelLogin()
  assert.equal(h.identity.getSnapshot().prompt, null, '取消后失败提示必须清除')
  assert.ok(h.published.length > beforeCancel, '清除提示要广播，页面才知道收起来')
  assert.equal(h.published.at(-1), null)

  // 关掉之后同一入口可以重新触发：修复前 `prompt` 还在，`ensureSession` 只会回 `busy`。
  const retry = start(h.identity)
  assert.equal(h.identity.getSnapshot().prompt?.status, 'prompt', '清掉失败提示后能重新发起同一动作')
  h.identity.cancelLogin()
  assert.deepEqual(await retry, { status: 'cancelled' })
})

test('有在途确认时 cancelLogin() 仍走 settlePending(cancelled)', async () => {
  const h = hubIdentity({ login: () => ({ result: Promise.resolve(transportFailure), cancel: () => {} }) })
  const pending = start(h.identity)

  h.identity.cancelLogin()
  assert.equal(h.identity.getSnapshot().prompt, null)
  assert.deepEqual(await pending, { status: 'cancelled' }, '先结算在途确认，返回 cancelled')
  assert.equal(h.calls.loginFromIntent, 0, '还没点登录就不发起登录')
})

test('登录在途时 cancelLogin() 先取消登录任务，已取消的登录返回后不复活提示', async () => {
  let settleLogin!: (value: HubResult<HubLoginResult>) => void
  const h = hubIdentity({
    login: () => ({ result: new Promise<HubResult<HubLoginResult>>((resolve) => { settleLogin = resolve }), cancel: () => {} }),
  })
  const pending = start(h.identity)
  const logging = h.identity.login()
  assert.equal(h.identity.getSnapshot().prompt?.status, 'logging-in')

  h.identity.cancelLogin()
  assert.equal(h.calls.taskCancel, 1, '在途登录任务先被取消')
  assert.equal(h.identity.getSnapshot().prompt, null)
  assert.deepEqual(await pending, { status: 'cancelled' })

  // 登录任务稍后才返回：`pending !== current`，不得把取消过的提示重新挂上。
  settleLogin(transportFailure)
  await logging
  assert.equal(h.identity.getSnapshot().prompt, null, '已取消的登录返回后不得复活提示')
})

test('登录成功后提示已是 null，cancelLogin() 不产生额外副作用', async () => {
  const h = hubIdentity({ login: () => ({ result: Promise.resolve(signedIn), cancel: () => {} }) })
  const pending = start(h.identity)

  await h.identity.login()
  assert.deepEqual(await pending, { status: 'confirm-again' })
  assert.equal(h.identity.getSnapshot().prompt, null, 'settlePending 先清提示再广播')

  const before = h.published.length
  h.identity.cancelLogin()
  assert.equal(h.identity.getSnapshot().prompt, null)
  assert.equal(h.published.length, before, '没有可清除的提示时不广播')
  assert.equal(h.calls.taskCancel, 0, '没有在途任务可取消')
  assert.equal(h.calls.invalidate, 0, '取消不得影响已建立的会话')
})

test('失败态的提示也能被页面卸载清掉：dispose 调的就是 cancelLogin', async () => {
  const h = hubIdentity({ login: () => ({ result: Promise.resolve(transportFailure), cancel: () => {} }) })
  const page = useCommunityLoginPrompt(h.identity)
  const pending = start(h.identity)
  await h.identity.login()
  assert.equal(page.prompt.value?.status, 'failed', '页面拿到失败提示')

  page.dispose()
  assert.equal(h.identity.getSnapshot().prompt, null, '卸载后身份面不残留失败提示')
  assert.deepEqual(await pending, { status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } })
})
