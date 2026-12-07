import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import type { ReportingScope, SaveOperation } from '../../src/features/result-reporting/contracts.ts'
import type { GuestCredentialTransport } from '../../src/platform/hub/guest-credential.ts'
import type { HubResultsPort, HubResultsRequest } from '../../src/platform/hub/results-port.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import type { TrustedReporting } from '../../src/platform/speed-test/reporting.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createOriginalRoundReporting } from '../../src/features/result-reporting/original-round.ts'
import { createWechatReportingPort } from '../../src/platform/wechat/reporting-port.ts'

// 本文件只验证游客成绩上报的接线：游客凭证何时签发、缓存在哪、401 如何重签、
// 404/429 如何降级。全部使用合成 Hub，不访问真实部署。
const ORIGIN = 'https://hub.example.invalid'
const RESULTS_BASE = `${ORIGIN}/api/v1/apps/ps-a`
const APP_ID = '00000000-0000-4000-8000-000000000001'
const DEPLOYMENT = 'fixture-deploy'
const MEMBER = 'aabbccdd-1234-4321-a123-000000000001'
const ROUND_ID = 'd0000000-0000-4000-8000-000000000001'
const NOW = 1_796_083_200_000
const POLICY = Object.freeze({ maxSubmitAgeMs: 3_600_000, receiptWindowMs: 604_800_000 })
const CREDENTIAL_TTL_MS = 86_400_000
const SUMMARY = Object.freeze({
  nodeId: 'fixture-site-a',
  methodId: 'speedtest-cn-v3',
  completedAtMs: NOW - 1_000,
  downloadBps: 512_000,
  uploadBps: 1_024_000,
  latencyMs: 28,
})
const APPLIED = Object.freeze({
  action: 'save',
  key: ROUND_ID,
  outcome: 'applied',
  appliedAtMs: NOW - 500,
  result: Object.freeze({
    resultId: 'd0000000-0000-4000-8000-000000000002',
    resultRevision: 'fixture-revision-1',
    retainedUntilMs: NOW + CREDENTIAL_TTL_MS,
    comparisonKey: 'fixture-comparison-key',
  }),
})

interface Reply {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
}

function credential(token: string, expiresAtMs = NOW + CREDENTIAL_TTL_MS): Reply {
  return { status: 201, body: { guestToken: token, expiresAtMs } }
}

/**
 * 合成装配：三类快照 + 两套出口。
 * `requestAsGuest` 只在 guest 快照下可用，`requestOnce` 只在 member 快照下可用，
 * 这样测试能直接看出端口走了哪条路径、绑定了哪个令牌。
 */
function guestRig(config: {
  /** 签发回执队列，按调用顺序消费。 */
  readonly issue?: readonly Reply[]
  /** 游客成绩回执队列，按调用顺序消费；可以是回执构造函数，用于回填真实轮次 id。 */
  readonly saves?: readonly (Reply | ((request: HubResultsRequest) => Reply))[]
  /** 成员成绩回执队列（只有成员回归用例会用到）。 */
  readonly memberSaves?: readonly Reply[]
  /** 是否注入组合方的「本轮按游客上报」决定。 */
  readonly confirmGuestRound?: boolean
  readonly kind?: 'guest' | 'member' | 'unavailable'
} = {}) {
  let now = NOW
  let kind: 'guest' | 'member' | 'unavailable' = config.kind ?? 'guest'
  let generation = kind === 'unavailable' ? 1 : 2
  const issues: HubHttpRequest[] = []
  const guestCalls: { readonly token: string, readonly request: HubResultsRequest }[] = []
  const memberCalls: HubResultsRequest[] = []
  const issueQueue = [...(config.issue ?? [])]
  const saveQueue = [...(config.saves ?? [])]
  const memberQueue = [...(config.memberSaves ?? [])]
  const listeners = new Set<() => void>()
  const credentialInstance = Object.freeze({})
  const continuity = Object.freeze({})
  let confirmations = 0

  function reply(queue: Reply[]): HubHttpResponse {
    const next = queue.shift()
    assert.ok(next, 'unexpected Hub egress')
    return {
      status: next.status,
      headers: next.headers ?? {},
      ...(next.body !== undefined ? { body: next.body } : {}),
    }
  }

  function replyGuest(request: HubResultsRequest): HubHttpResponse {
    const next = saveQueue.shift()
    assert.ok(next, 'unexpected Hub egress')
    const resolved = typeof next === 'function' ? next(request) : next
    return {
      status: resolved.status,
      headers: resolved.headers ?? {},
      ...(resolved.body !== undefined ? { body: resolved.body } : {}),
    }
  }

  function transition(to: 'guest' | 'member' | 'unavailable') {
    kind = to
    generation++
    for (const listener of listeners) {
      listener()
    }
  }

  const session: OwnResultsSessionPort = {
    current(): OwnResultsScope | undefined {
      return kind === 'member'
        ? {
            deployment: DEPLOYMENT,
            apiTarget: RESULTS_BASE,
            appId: APP_ID,
            subjectId: MEMBER,
            credentialInstance,
            continuity,
            claim: false,
          }
        : undefined
    },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    requestOnce() {
      throw new Error('reporting port must use the results port')
    },
  }

  const issue: GuestCredentialTransport = {
    requestOnce(request) {
      issues.push(request)
      return { result: Promise.resolve(reply(issueQueue)), cancel() {} }
    },
  }

  const results: HubResultsPort = {
    appBase: RESULTS_BASE,
    environment: DEPLOYMENT,
    current: () => kind === 'member'
      ? Object.freeze({ kind: 'member' as const, generation, userId: MEMBER })
      : Object.freeze({ kind, generation }),
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    credentialExpiresAtMs: () => kind === 'member' ? now + CREDENTIAL_TTL_MS : undefined,
    requestOnce(_snapshot, request) {
      assert.equal(kind, 'member', '成员出口只用于成员快照')
      memberCalls.push(request)
      return { result: Promise.resolve(reply(memberQueue)), cancel() {} }
    },
    requestAsGuest(token, request) {
      assert.equal(kind, 'guest', '游客出口只用于游客快照')
      guestCalls.push({ token, request })
      return { result: Promise.resolve(replyGuest(request)), cancel() {} }
    },
  }

  const randomBytes = new Uint8Array(64)
  for (let index = 0; index < 16; index++) {
    randomBytes[index] = index
  }
  const port: TrustedReporting = createWechatReportingPort({
    session,
    results,
    appId: APP_ID,
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    resultsBase: RESULTS_BASE,
    methodId: SUMMARY.methodId,
    policy: POLICY,
    now: () => now,
    random: async length => randomBytes.slice(0, length),
    guest: {
      issue,
      ...(config.confirmGuestRound
        ? {
            // 组合方的显式本地决定：本轮没有成员会话，按游客上报。
            // 返回内核那套分类：`already-set` 不是失败，端口会按最新快照继续。
            confirmGuestRound: () => {
              confirmations++
              if (kind !== 'unavailable') {
                return { ok: false, reason: 'already-set' } as const
              }
              transition('guest')
              return { ok: true } as const
            },
          }
        : {}),
    },
  })

  return {
    port,
    issues,
    guestCalls,
    memberCalls,
    confirmations: () => confirmations,
    kind: () => kind,
    signOut() {
      transition('unavailable')
    },
    signIn() {
      transition('member')
    },
    setNow(next: number) {
      now = next
    },
  }
}

function operation(scope: ReportingScope, roundId = ROUND_ID): SaveOperation {
  return Object.freeze({ scope, roundId, authorizeSend: () => true })
}

function guestScope(port: TrustedReporting): ReportingScope {
  const authorization = port.readAuthorization()
  assert.ok(authorization, '游客授权必须在凭证签发后可用')
  assert.equal(authorization.scope.subjectKind, 'guest')
  return authorization.scope
}

test('G01: 游客首轮拿不到授权时先签发一次，缓存后按 PrecisionGuest 上报且正文带 intent:"auto"', async () => {
  const r = guestRig({ issue: [credential('guest-token-1')], saves: [{ status: 201, body: APPLIED }] })
  // 首轮需要时同步返回 undefined，并异步签发一次。
  assert.equal(r.port.readAuthorization(), undefined)
  assert.equal(r.issues.length, 1)
  const [issued] = r.issues
  assert.ok(issued)
  // 签发是匿名 POST：无正文、无账号头、无动作键。
  assert.equal(issued.method, 'POST')
  assert.equal(issued.url, `${RESULTS_BASE}/precision-speed/results/guest-credentials`)
  assert.deepEqual(issued.headers, { 'Cache-Control': 'no-store' })
  assert.equal(issued.body, undefined)

  await setImmediate()
  const scope = guestScope(r.port)
  assert.equal(scope.subjectId, 'guest')
  assert.equal(scope.apiTarget, ORIGIN)
  // 授权窗取签发回执的到期时刻，不由本端推测。
  assert.equal(r.port.readAuthorization()?.credentialExpiresAtMs, NOW + CREDENTIAL_TTL_MS)

  const sending = r.port.save(operation(scope), { summary: SUMMARY, intent: 'auto' })
  assert.equal(r.guestCalls.length, 1)
  const [call] = r.guestCalls
  assert.ok(call)
  assert.equal(call.token, 'guest-token-1')
  assert.equal(call.request.method, 'PUT')
  assert.equal(call.request.path, `${RESULTS_BASE}/precision-speed/me/results/${ROUND_ID}`)
  assert.deepEqual(call.request.body, { summary: SUMMARY, intent: 'auto' })
  // 令牌不经成绩核心：端口只在出站这一层持有它。
  assert.equal(JSON.stringify(call.request).includes('guest-token-1'), false)
  // 成员出口一次都没用。
  assert.deepEqual(r.memberCalls, [])

  const response = await sending
  assert.equal(response.status, 201)
  assert.equal(response.scope, scope)
  // 同一凭证在后续轮次直接复用，不再签发。
  assert.equal(r.port.readAuthorization()?.scope.credentialInstance, scope.credentialInstance)
  assert.equal(r.issues.length, 1)
})

test('G02: 游客令牌失效收到 401 时重签一次并重发成功，授权纪元保持不变', async () => {
  const r = guestRig({
    issue: [credential('guest-token-1'), credential('guest-token-2')],
    saves: [{ status: 401, body: { code: 'unauthorized', message: 'x', details: null } }, { status: 201, body: APPLIED }],
  })
  void r.port.readAuthorization()
  await setImmediate()
  const before = r.port.readAuthorization()
  assert.ok(before)

  const sending = r.port.save(operation(before.scope), { summary: SUMMARY, intent: 'auto' })
  await setImmediate()
  // 401 之后只重签一次，然后只重发一次。
  assert.equal(r.issues.length, 2)
  assert.equal(r.guestCalls.length, 2)
  assert.equal(r.guestCalls[0]?.token, 'guest-token-1')
  assert.equal(r.guestCalls[1]?.token, 'guest-token-2')

  const response = await sending
  assert.equal(response.status, 201)
  // 重签只换令牌，不换授权纪元：在途轮次不会因为重签丢掉刚成功的回执。
  assert.equal(r.port.readAuthorization()?.scope.credentialInstance, before.scope.credentialInstance)
  assert.equal(r.port.readAuthorization()?.credentialExpiresAtMs, before.credentialExpiresAtMs)
})

test('G03: 签发 404 降级为本机只存，不重试也不发成绩', async () => {
  const r = guestRig({ issue: [{ status: 404, body: { code: 'not_found', message: 'x', details: null } }] })
  assert.equal(r.port.readAuthorization(), undefined)
  await setImmediate()
  // 端点不存在：本实例不再尝试签发。
  assert.equal(r.port.readAuthorization(), undefined)
  await setImmediate()
  assert.equal(r.port.readAuthorization(), undefined)
  assert.equal(r.issues.length, 1)

  // 没有可用凭证时，游客轮不出站。
  const scope = {
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    appId: APP_ID,
    subjectKind: 'guest' as const,
    subjectId: 'guest',
    credentialInstance: Object.freeze({}),
    continuity: Object.freeze({}),
  }
  await assert.rejects(r.port.save(operation(scope), { summary: SUMMARY, intent: 'auto' }), /reporting scope changed/)
  await assert.rejects(r.port.readSaveReceipt(operation(scope)), /reporting scope changed/)
  assert.equal(r.guestCalls.length, 0)
})

test('G04: 签发 429 按 Retry-After 退避，退避期内不签发不上报，到期后才重签', async () => {
  const r = guestRig({
    issue: [
      { status: 429, headers: { 'retry-after': '7' }, body: { code: 'too_many_requests', message: 'x', details: null } },
      credential('guest-token-late'),
    ],
  })
  assert.equal(r.port.readAuthorization(), undefined)
  await setImmediate()
  assert.equal(r.issues.length, 1)

  // 退避期内：本轮不上报，也不再签发。
  r.setNow(NOW + 6_000)
  assert.equal(r.port.readAuthorization(), undefined)
  await setImmediate()
  assert.equal(r.issues.length, 1)

  // 退避到期后可以重签；拿到凭证才给授权。
  r.setNow(NOW + 7_000)
  assert.equal(r.port.readAuthorization(), undefined)
  await setImmediate()
  assert.equal(r.issues.length, 2)
  assert.equal(guestScope(r.port).subjectId, 'guest')
})

test('G05: 退出登录后没有成员会话，本轮决定按游客上报即签发并以 PrecisionGuest 保存成功', async () => {
  const r = guestRig({
    kind: 'member',
    confirmGuestRound: true,
    issue: [credential('guest-token-after-signout')],
    saves: [{ status: 201, body: APPLIED }],
  })
  // 成员状态：授权来自成员会话。
  const memberAuthorization = r.port.readAuthorization()
  assert.ok(memberAuthorization)
  assert.equal(memberAuthorization.scope.subjectKind, 'member')
  assert.equal(r.confirmations(), 0)

  // 退出：内核先落到 unavailable，端口按组合方的显式决定确认游客。
  r.signOut()
  assert.equal(r.port.readAuthorization(), undefined)
  assert.equal(r.confirmations(), 1)
  assert.equal(r.kind(), 'guest')
  await setImmediate()

  const scope = guestScope(r.port)
  const sending = r.port.save(operation(scope), { summary: SUMMARY, intent: 'auto' })
  assert.equal(r.guestCalls.length, 1)
  assert.equal(r.guestCalls[0]?.token, 'guest-token-after-signout')
  const response = await sending
  assert.equal(response.status, 201)
  assert.equal(response.scope, scope)
})

test('G06: 成员路径不受影响，仍走唯一 Bearer 出口且不签发游客凭证', async () => {
  const r = guestRig({ kind: 'member', memberSaves: [{ status: 201, body: APPLIED }] })
  const authorization = r.port.readAuthorization()
  assert.ok(authorization)
  assert.equal(authorization.scope.subjectKind, 'member')
  assert.equal(authorization.scope.subjectId, MEMBER)

  const response = await r.port.save(operation(authorization.scope), { summary: SUMMARY, intent: 'auto' })
  assert.equal(response.status, 201)
  assert.equal(r.memberCalls.length, 1)
  // 成员轮一次都不碰游客出口，也不签发游客凭证。
  assert.deepEqual(r.guestCalls, [])
  assert.deepEqual(r.issues, [])
})

test('G07: 游客实测经原轮模块保存成功并带 intent:"auto"；凭证未就绪的首轮仍只存本机', async () => {
  const r = guestRig({
    issue: [credential('guest-token-round')],
    // 回执必须回填真实轮次 id：保存回执按原键绑定，抄错键就不能算已保存。
    saves: [request => ({
      status: 201,
      body: {
        action: 'save',
        key: request.path.split('/').at(-1),
        outcome: 'applied',
        appliedAtMs: NOW - 500,
        result: {
          resultId: 'd0000000-0000-4000-8000-000000000002',
          resultRevision: 'fixture-revision-1',
          retainedUntilMs: NOW + CREDENTIAL_TTL_MS,
          comparisonKey: 'fixture-comparison-key',
        },
      },
    })],
  })
  // 安全 UUID 池是异步填充的：先用一次立即调度让池非空。
  await setImmediate()

  const reporting = createOriginalRoundReporting({
    now: () => NOW,
    createSecureUuidV4: () => r.port.createSecureUuidV4(),
    readAuthorization: () => r.port.readAuthorization(),
    readSaveRegistration: (scope, nodeId, methodId) => r.port.readSaveRegistration(scope, nodeId, methodId),
    startMeasurement: generation => ({
      result: Promise.resolve({
        kind: 'qualified' as const,
        generation,
        nodeId: SUMMARY.nodeId,
        methodId: SUMMARY.methodId,
        completedAtMs: NOW,
        download: { bytes: 64_000, elapsedMs: 1_000, limited: false },
        upload: { bytes: 128_000, elapsedMs: 1_000, limited: false },
        latencyMs: SUMMARY.latencyMs,
      }),
      cancel() {},
    }),
    save: (operation, body) => r.port.save(operation, body),
    readSaveReceipt: operation => r.port.readSaveReceipt(operation),
    resolveApprovedMethod: (scope, completion) => r.port.resolveApprovedMethod(scope, completion),
    subscribeInvalidation: invalidate => r.port.subscribeInvalidation(invalidate),
  })

  // 首轮：还没有游客凭证，本轮按本机只存处理（签发已在这一轮触发）。
  const first = reporting.startRound()
  await first.localResult
  await first.dispatch()
  assert.equal(first.status().kind, 'local-only')
  assert.equal(r.issues.length, 1)
  await setImmediate()

  // 第二轮：凭证已缓存，游客轮经原轮模块真实出站并拿到已应用回执。
  const second = reporting.startRound()
  await second.localResult
  assert.equal(second.status().kind, 'ready')
  const dispatched = second.dispatch()
  assert.equal(r.guestCalls.length, 1)
  assert.equal(r.guestCalls[0]?.token, 'guest-token-round')
  assert.equal(r.guestCalls[0]?.request.body?.intent, 'auto')
  await dispatched
  assert.equal(second.status().kind, 'confirmed')
})
