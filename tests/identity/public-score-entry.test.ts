import type { EnsureSessionResult, IdentityAction, IdentityCredential, IdentitySurface } from '../../src/features/identity/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authFailureMessage } from '../../src/features/identity/copy.ts'
import { openPublicScoreEntry } from '../../src/features/identity/public-score-entry.ts'

const credential: IdentityCredential = { sessionToken: 'hub:2:member', expiresAtMs: Number.MAX_SAFE_INTEGER }

/**
 * 合成身份面：只实现入口会读的两件事（当前凭据、确认登录），并记录调用过的动作键。
 * `answer` 决定 `ensureSession` 如何结算，用来模拟登录成功、取消、占用与失败。
 */
function fakeIdentity(access: IdentityCredential | null, answer: () => Promise<EnsureSessionResult>) {
  const calls = { ensureSession: [] as IdentityAction[], currentCredential: 0 }
  const surface: Pick<IdentitySurface, 'currentCredential' | 'ensureSession'> = {
    currentCredential() {
      calls.currentCredential++
      return access
    },
    ensureSession(action) {
      calls.ensureSession.push(action)
      return answer()
    },
  }
  return { surface, calls }
}

test('已登录且有保存回执时直接进公开预览，不触发登录', async () => {
  let asked = 0
  const { surface, calls } = fakeIdentity(credential, () => {
    asked++
    return Promise.resolve({ status: 'cancelled' })
  })
  const outcome = await openPublicScoreEntry(surface, '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(outcome, { status: 'open', resultId: '11111111-1111-4111-8111-111111111111' })
  assert.equal(asked, 0)
  assert.deepEqual(calls.ensureSession, [])
})

test('已登录但本轮没有保存回执时给出「需要先保存」，不拿本机轮次键凑预览目标', async () => {
  const { surface } = fakeIdentity(credential, () => Promise.resolve({ status: 'cancelled' }))
  assert.deepEqual(await openPublicScoreEntry(surface, undefined), { status: 'needs-save' })
})

test('未登录时先走「公开成绩」的登录再进预览：动作键是 publish-score', async () => {
  const { surface, calls } = fakeIdentity(null, () => Promise.resolve({ status: 'confirm-again' }))
  const outcome = await openPublicScoreEntry(surface, '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(outcome, { status: 'open', resultId: '11111111-1111-4111-8111-111111111111' })
  assert.deepEqual(calls.ensureSession, ['publish-score'])
})

test('登录成功但登录前就没有回执时，登录之后仍给「需要先保存」而不是空点', async () => {
  const { surface } = fakeIdentity(null, () => Promise.resolve({ status: 'ready', credential }))
  assert.deepEqual(await openPublicScoreEntry(surface, undefined), { status: 'needs-save' })
})

test('取消、占用与失败原样返回：调用方据此保持结果区不动', async () => {
  const cancelled = fakeIdentity(null, () => Promise.resolve({ status: 'cancelled' }))
  assert.deepEqual(await openPublicScoreEntry(cancelled.surface, 'id-1'), { status: 'cancelled' })

  const busy = fakeIdentity(null, () => Promise.resolve({ status: 'busy' }))
  assert.deepEqual(await openPublicScoreEntry(busy.surface, 'id-1'), { status: 'busy' })

  const error = { code: 'UNAVAILABLE', retryable: true } as const
  const failed = fakeIdentity(null, () => Promise.resolve({ status: 'failed', error }))
  assert.deepEqual(await openPublicScoreEntry(failed.surface, 'id-1'), { status: 'failed', message: authFailureMessage(error) })
})
