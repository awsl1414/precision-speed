import type { CloudMutationV1, CloudRequestV1 } from '../../shared/cloud/index.ts'
import type { EnsureSessionResult } from '../../src/features/identity/contracts.ts'
import type { ModerationAccessState } from '../../src/features/moderation/access.ts'
import type { ReportPromptState } from '../../src/features/moderation/report-prompt.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与举报服务共用 Node 原生测试运行器。
import { test } from 'node:test'
import { createModerationAccess } from '../../src/features/moderation/access.ts'
import { createModerationClient, ModerationError } from '../../src/features/moderation/client.ts'
import { createReportPrompt } from '../../src/features/moderation/report-prompt.ts'
import { createWechatCloud, WechatCloudError } from '../../src/platform/wechat/cloud.ts'

const ready = { status: 'ready', credential: { sessionToken: 'test-token', expiresAtMs: 5000 } } as const
const target = { targetType: 'reply', targetId: 'reply-1' } as const
const request = { requestId: 'report-request', startedAtMs: 1000 }

test('report selection waits for confirmation, returns from login for confirmation and retries the same mutation', async () => {
  const sessions: EnsureSessionResult[] = [{ status: 'cancelled' }, { status: 'confirm-again' }, ready, ready, ready]
  const mutations: CloudMutationV1[] = []
  let identityChecks = 0
  let state!: ReportPromptState
  const prompt = createReportPrompt({
    identity: {
      ensureSession: async (action) => {
        assert.equal(action, 'report')
        identityChecks++
        return sessions.shift()!
      },
      invalidateSession: () => assert.fail('session should stay valid'),
    },
    submit: async (input, token, mutation) => {
      assert.deepEqual(input, { ...target, reason: 'personalInfo' })
      assert.equal(token, ready.credential.sessionToken)
      mutations.push(mutation)
      if (mutations.length === 1) {
        throw new WechatCloudError('transport')
      }
      return { result: mutations.length === 2 ? 'submitted' : 'duplicate', reportId: 'report-1' }
    },
    newMutation: () => ({ ...request, requestId: `${request.requestId}-${mutations.length}` }),
    publish: value => state = value,
  })

  prompt.open(target)
  await prompt.confirm()
  prompt.select('personalInfo')
  assert.equal(identityChecks, 0)
  await prompt.confirm()
  assert.equal(state.reason, 'personalInfo')
  await prompt.confirm()
  assert.equal(state.reason, 'personalInfo')
  assert.deepEqual(mutations, [])

  const first = prompt.confirm()
  assert.equal(await prompt.confirm(), undefined)
  assert.equal(await first, undefined)
  assert.equal(state.error?.retryable, true)
  assert.equal(state.reasonLocked, true)
  prompt.open(null)
  prompt.open({ targetType: 'post', targetId: target.targetId })
  assert.equal(state.reason, undefined)
  prompt.open(target)
  prompt.select('other')
  assert.equal(state.reason, 'personalInfo')
  assert.equal(await prompt.confirm(), 'submitted')
  assert.deepEqual(mutations[0], mutations[1])

  prompt.open(null)
  prompt.open(target)
  prompt.select('personalInfo')
  assert.equal(await prompt.confirm(), 'duplicate')
  assert.notEqual(mutations[1]!.requestId, mutations[2]!.requestId)
})

test('report session loss preserves the confirmed reason and mutation through login', async () => {
  const sessions: EnsureSessionResult[] = [ready, { status: 'confirm-again' }, ready]
  const mutations: CloudMutationV1[] = []
  const invalidated: string[] = []
  let state!: ReportPromptState
  const prompt = createReportPrompt({
    identity: { ensureSession: async () => sessions.shift()!, invalidateSession: token => invalidated.push(token) },
    submit: async (input, _, mutation) => {
      assert.equal(input.reason, 'other')
      mutations.push(mutation)
      if (mutations.length === 1) {
        throw new ModerationError({ code: 'AUTH_REQUIRED', retryable: false })
      }
      return { result: 'submitted', reportId: 'report-1' }
    },
    newMutation: () => ({ ...request }),
    publish: value => state = value,
  })

  prompt.open(target)
  prompt.select('other')
  assert.equal(await prompt.confirm(), undefined)
  assert.deepEqual(invalidated, ['test-token'])
  assert.equal(mutations.length, 1)
  assert.equal(state.reason, 'other')
  assert.equal(await prompt.confirm(), 'submitted')
  assert.equal(mutations[0], mutations[1])
})

test('maintenance checks every call and blocks stale roles and cancelled login', async () => {
  const sessions: EnsureSessionResult[] = [ready, { status: 'failed', error: { code: 'FORBIDDEN', retryable: false } }, { status: 'cancelled' }]
  const states: ModerationAccessState[] = []
  let requests = 0
  const access = createModerationAccess({
    ensureSession: async (action) => {
      assert.equal(action, 'moderate')
      return sessions.shift()!
    },
    invalidateSession: () => assert.fail('role denial does not invalidate the session'),
    getSnapshot: () => ({ session: { status: 'guest' }, prompt: null }),
    cancelLogin: () => {},
  }, value => states.push(value))
  const read = async () => ++requests

  assert.equal(await access.run(read), 1)
  assert.equal(await access.run(read), undefined)
  assert.equal(await access.run(read), undefined)
  assert.deepEqual(states, [{ phase: 'ready' }, { phase: 'forbidden' }, { phase: 'login' }])
  assert.equal(requests, 1)
  assert.equal(sessions.length, 0)
})

test('maintenance relogin retries a read and requires a second explicit write confirmation', async () => {
  const sessions: EnsureSessionResult[] = [ready, { status: 'confirm-again' }, ready, ready, { status: 'confirm-again' }, ready]
  const invalidated: string[] = []
  let writes = 0
  let reads = 0
  const expired = new ModerationError({ code: 'AUTH_REQUIRED', retryable: false })
  const access = createModerationAccess({
    ensureSession: async () => sessions.shift()!,
    invalidateSession: token => invalidated.push(token),
    getSnapshot: () => ({ session: { status: 'guest' }, prompt: null }),
    cancelLogin: () => {},
  }, () => {})

  assert.equal(await access.run(async () => {
    if (++reads === 1) {
      throw expired
    }
    return reads
  }), 2)

  const write = async () => {
    if (++writes === 1) {
      throw expired
    }
    return writes
  }
  assert.equal(await access.run(write, 'write'), undefined)
  assert.equal(writes, 1)
  assert.equal(await access.run(write, 'write'), 2)
  assert.deepEqual(invalidated, ['test-token', 'test-token'])
  assert.equal(sessions.length, 0)
})

test('client sends scoped requests and surfaces absent wiring and cursor failures', async () => {
  const calls: CloudRequestV1[] = []
  const cloud = createWechatCloud({ enabled: true, env: 'test-only' }, {
    cloud: {
      init() {},
      async callFunction({ data: { precisionBusinessRequest: data } }) {
        calls.push(data)
        const meta = { requestId: 'fixture', serverTimeMs: 1000 }
        if (data.op === 'moderation.reports') {
          return { result: { ...meta, ok: false, error: { code: 'CURSOR_INVALID', retryable: false } } }
        }
        if (data.op === 'moderation.report') {
          return { result: { ...meta, ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'op', reason: 'unsupported_operation' }] } } }
        }
        return { result: { ...meta, ok: true, data: { reportId: 'report-1', state: 'processed', outcome: 'targetRemoved', processedAtMs: 1000 } } }
      },
    },
  })
  const client = createModerationClient(cloud.call)

  await assert.rejects(client.list({ cursor: 'cursor-1' }, 'guest'), (error: unknown) => error instanceof ModerationError && error.code === 'CURSOR_INVALID')
  await assert.rejects(client.detail('report-1', 'maintainer'), (error: unknown) =>
    error instanceof ModerationError && error.code === 'UNAVAILABLE' && error.retryable)
  const input = { reportId: 'report-1', expectedTargetRevision: 3 }
  assert.equal((await client.takeDown(input, 'maintainer', request)).outcome, 'targetRemoved')
  assert.deepEqual(calls, [
    { v: 1, op: 'moderation.reports', sessionToken: 'guest', input: { cursor: 'cursor-1' } },
    { v: 1, op: 'moderation.report', sessionToken: 'maintainer', input: { reportId: 'report-1' } },
    { v: 1, op: 'moderation.takeDown', sessionToken: 'maintainer', input, mutation: request },
  ])

  const unavailable = createModerationClient(createWechatCloud().call)
  await assert.rejects(unavailable.detail('report-1', 'maintainer'), (error: unknown) =>
    error instanceof WechatCloudError && error.reason === 'not-configured' && error.retryable)
})
