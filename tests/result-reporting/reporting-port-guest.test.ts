import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import type { ReportingBinding, ReportingCredential, SaveOperation } from '../../src/features/result-reporting/contracts.ts'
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
/**
 * 合成装配：三类快照 + 两套出口。
 * `requestAsGuest` 只在 guest 快照下可用，`requestOnce` 只在 member 快照下可用，
 * 这样测试能直接看出端口走了哪条路径、绑定了哪个令牌。
 *
 * 时钟与定时器都由本夹具驱动：端口「等签发」的上限必须能在这里被推进，
 * 否则既验不了超时，也会让用例真的等 31 秒。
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
  /** 签发回执延迟多少毫秒到达；省略表示立即回执。 */
  readonly issueDelayMs?: number
  /** 签发永不回执：用来验证等待有上限，且测速启动不受影响。 */
  readonly issueNeverArrives?: boolean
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
  const timers: { at: number, run: () => void, cancelled: boolean }[] = []
  let confirmations = 0

  function schedule(delayMs: number, run: () => void): () => void {
    const timer = { at: now + delayMs, run, cancelled: false }
    timers.push(timer)
    return () => {
      timer.cancelled = true
    }
  }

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
      if (config.issueNeverArrives) {
        return { result: new Promise<HubHttpResponse>(() => {}), cancel() {} }
      }
      if (config.issueDelayMs === undefined) {
        return { result: Promise.resolve(reply(issueQueue)), cancel() {} }
      }
      return {
        result: new Promise<HubHttpResponse>((resolve) => {
          schedule(config.issueDelayMs!, () => resolve(reply(issueQueue)))
        }),
        cancel() {},
      }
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
    schedule,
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
    now: () => now,
    /** 推进时钟并触发到期的定时器（端口「等签发」的上限就走这里）。 */
    async advance(ms: number) {
      now += ms
      for (const timer of timers) {
        if (!timer.cancelled && timer.at <= now) {
          timer.cancelled = true
          timer.run()
        }
      }
      await setImmediate()
    },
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

/** 本轮提交窗截止：给足一小时，等待签发的上限仍由端口按 31 秒截断。 */
const DEADLINE = NOW + POLICY.maxSubmitAgeMs

function operation(binding: ReportingBinding, roundId = ROUND_ID): SaveOperation {
  return Object.freeze({ binding, roundId, deadlineMs: DEADLINE, authorizeSend: () => true })
}

function guestBinding(port: TrustedReporting): ReportingBinding {
  const binding = port.readBinding()
  assert.ok(binding, '游客绑定必须在起测时就可捕获')
  assert.equal(binding.subjectKind, 'guest')
  return binding
}

async function guestCredential(port: TrustedReporting): Promise<ReportingCredential> {
  const credential = await port.resolveCredential(guestBinding(port), DEADLINE)
  assert.ok(credential, '游客凭证必须在提交时解析出来')
  assert.equal(credential.scope.subjectKind, 'guest')
  return credential
}

/** 已应用回执：轮次 id 必须回填真实请求里的原键，抄错键就不能算已保存。 */
function appliedReply(request: HubResultsRequest): Reply {
  return {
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
  }
}

/** 原轮模块的真实接线：起测与出站都经端口，用来验证「首轮能不能上报」。 */
function roundReporting(
  r: ReturnType<typeof guestRig>,
  hooks: { readonly onStart?: () => void } = {},
) {
  return createOriginalRoundReporting({
    now: () => r.now(),
    createSecureUuidV4: () => r.port.createSecureUuidV4(),
    readBinding: () => r.port.readBinding(),
    readSaveRegistration: (binding, nodeId, methodId) => r.port.readSaveRegistration(binding, nodeId, methodId),
    resolveCredential: (binding, deadlineMs) => r.port.resolveCredential(binding, deadlineMs),
    startMeasurement: (generation) => {
      hooks.onStart?.()
      return {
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
      }
    },
    save: (operation, body) => r.port.save(operation, body),
    readSaveReceipt: operation => r.port.readSaveReceipt(operation),
    recordFailure: (kind, stage) => r.port.recordFailure(kind, stage),
    readFailure: () => r.port.readFailure(),
  })
}

test('G01: 冷启动首轮：绑定立即可得，凭证在提交时才签发，随后按 PrecisionGuest 上报', async () => {
  const r = guestRig({ kind: 'unavailable', confirmGuestRound: true, issue: [credential('guest-token-1')], saves: [{ status: 201, body: APPLIED }] })
  await setImmediate()

  // 起测只捕获身份绑定：此刻还没有任何凭证，也没有发出签发请求。
  const binding = guestBinding(r.port)
  assert.equal(r.confirmations(), 1)
  assert.deepEqual(binding.policy, { maxSubmitAgeMs: POLICY.maxSubmitAgeMs, receiptWindowMs: POLICY.receiptWindowMs })
  assert.equal(r.issues.length, 0, '起测不触发签发')

  // 提交时才签发：这是匿名 POST，无正文、无账号头、无动作键。
  const resolved = await guestCredential(r.port)
  assert.equal(r.issues.length, 1)
  const [issued] = r.issues
  assert.ok(issued)
  assert.equal(issued.method, 'POST')
  assert.equal(issued.url, `${RESULTS_BASE}/precision-speed/guest-credentials`)
  assert.deepEqual(issued.headers, { 'Cache-Control': 'no-store' })
  assert.equal(issued.body, undefined)
  assert.equal(resolved.credentialExpiresAtMs, NOW + CREDENTIAL_TTL_MS)

  const sending = r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' })
  await setImmediate()
  assert.equal(r.guestCalls.length, 1)
  const [call] = r.guestCalls
  assert.ok(call)
  assert.equal(call.token, 'guest-token-1')
  assert.equal(call.request.method, 'PUT')
  assert.equal(call.request.path, `${RESULTS_BASE}/precision-speed/me/results/${ROUND_ID}`)
  assert.deepEqual(call.request.body, { summary: SUMMARY, intent: 'auto' })
  // 令牌不经成绩核心：端口只在出站这一层持有它。
  assert.equal(JSON.stringify(call.request).includes('guest-token-1'), false)
  assert.deepEqual(r.memberCalls, [])

  const response = await sending
  assert.equal(response.status, 201)
  // 同一凭证在后续提交直接复用，不再签发。
  await guestCredential(r.port)
  assert.equal(r.issues.length, 1)
})

test('G02: 游客令牌失效收到 401 时重签一次并重发成功，授权纪元保持不变', async () => {
  const r = guestRig({
    issue: [credential('guest-token-1'), credential('guest-token-2')],
    saves: [{ status: 401, body: { code: 'unauthorized', message: 'x', details: null } }, { status: 201, body: APPLIED }],
  })
  const binding = guestBinding(r.port)
  const before = await guestCredential(r.port)

  const sending = r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' })
  await setImmediate()
  // 401 之后只重签一次，然后只重发一次。
  assert.equal(r.issues.length, 2)
  assert.equal(r.guestCalls.length, 2)
  assert.equal(r.guestCalls[0]?.token, 'guest-token-1')
  assert.equal(r.guestCalls[1]?.token, 'guest-token-2')

  const response = await sending
  assert.equal(response.status, 201)
  // 重签只换令牌，不换授权纪元：在途轮次不会因为重签丢掉刚成功的回执。
  const after = await guestCredential(r.port)
  assert.equal(after.scope.credentialInstance, before.scope.credentialInstance)
  assert.equal(after.credentialExpiresAtMs, before.credentialExpiresAtMs)
})

test('G03: 签发 404 时提交阶段判 guest-credential，本实例不再重试，也不发成绩', async () => {
  const r = guestRig({ kind: 'unavailable', confirmGuestRound: true, issue: [{ status: 404, body: { code: 'not_found', message: 'x', details: null } }] })
  // 绑定照样可得：能力未交付不影响「这轮属于谁」。
  const binding = guestBinding(r.port)
  assert.equal(await r.port.resolveCredential(binding, DEADLINE), undefined)
  assert.equal(r.port.lastReportingFailure(), 'guest-credential')
  // 端点不存在：本实例不再尝试签发。
  assert.equal(await r.port.resolveCredential(binding, DEADLINE), undefined)
  assert.equal(r.issues.length, 1)

  await assert.rejects(r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' }), /reporting credential unavailable/)
  assert.equal(r.guestCalls.length, 0)
})

test('G04: 签发 429 按 Retry-After 退避，退避期内不签发不上报，到期后才重签', async () => {
  const r = guestRig({
    issue: [
      { status: 429, headers: { 'retry-after': '7' }, body: { code: 'too_many_requests', message: 'x', details: null } },
      credential('guest-token-late'),
    ],
  })
  const binding = guestBinding(r.port)
  assert.equal(await r.port.resolveCredential(binding, DEADLINE), undefined)
  assert.equal(r.port.lastReportingFailure(), 'guest-credential')
  assert.equal(r.issues.length, 1)

  // 退避期内：本轮不上报，也不再签发。
  r.setNow(NOW + 6_000)
  assert.equal(await r.port.resolveCredential(binding, NOW + 6_000 + POLICY.maxSubmitAgeMs), undefined)
  assert.equal(r.issues.length, 1)

  // 退避到期后可以重签；拿到凭证才给出授权。
  r.setNow(NOW + 7_000)
  const resolved = await r.port.resolveCredential(binding, NOW + 7_000 + POLICY.maxSubmitAgeMs)
  assert.ok(resolved)
  assert.equal(resolved.scope.subjectId, 'guest')
  assert.equal(r.issues.length, 2)
})

test('G05: 退出登录后没有成员会话，本轮决定按游客上报即签发并以 PrecisionGuest 保存成功', async () => {
  const r = guestRig({
    kind: 'member',
    confirmGuestRound: true,
    issue: [credential('guest-token-after-signout')],
    saves: [{ status: 201, body: APPLIED }],
  })
  // 成员状态：绑定来自成员会话，一次都不签发游客凭证。
  const memberBinding = r.port.readBinding()
  assert.ok(memberBinding)
  assert.equal(memberBinding.subjectKind, 'member')
  assert.equal(r.confirmations(), 0)
  assert.equal(r.issues.length, 0)

  // 退出：内核先落到 unavailable，端口按组合方的显式决定确认游客。
  r.signOut()
  const binding = guestBinding(r.port)
  assert.equal(r.confirmations(), 1)
  assert.equal(r.kind(), 'guest')

  const sending = r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' })
  await setImmediate()
  assert.equal(r.guestCalls.length, 1)
  assert.equal(r.guestCalls[0]?.token, 'guest-token-after-signout')
  const response = await sending
  assert.equal(response.status, 201)
})

test('G06: 成员路径不受影响，仍走唯一 Bearer 出口且不签发游客凭证', async () => {
  const r = guestRig({ kind: 'member', memberSaves: [{ status: 201, body: APPLIED }] })
  const binding = r.port.readBinding()
  assert.ok(binding)
  assert.equal(binding.subjectKind, 'member')
  assert.equal(binding.subjectId, MEMBER)
  const resolved = await r.port.resolveCredential(binding, DEADLINE)
  assert.ok(resolved)

  const response = await r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' })
  assert.equal(response.status, 201)
  assert.equal(r.memberCalls.length, 1)
  // 成员轮一次都不碰游客出口，也不签发游客凭证。
  assert.deepEqual(r.guestCalls, [])
  assert.deepEqual(r.issues, [])
})

test('G07: 签发耗时 2 秒、测速 10 秒时，首轮经原轮模块上报成功（不再落成本机只存）', async () => {
  const r = guestRig({
    kind: 'unavailable',
    confirmGuestRound: true,
    issueDelayMs: 2_000,
    issue: [credential('guest-token-slow')],
    saves: [appliedReply],
  })
  await setImmediate()

  let startedAt = 0
  const reporting = roundReporting(r, { onStart: () => startedAt = r.now() })
  const round = reporting.startRound()
  // 起测同步开始：签发还没回执，测速不等它。
  assert.equal(startedAt, NOW)
  assert.equal(r.issues.length, 0)

  await round.localResult
  assert.equal(round.status().kind, 'ready')

  // 提交阶段等签发：2 秒后回执到达，本轮仍然上报成功。
  const dispatched = round.dispatch()
  await r.advance(2_000)
  await dispatched
  assert.equal(round.status().kind, 'confirmed')
  assert.equal(r.guestCalls[0]?.token, 'guest-token-slow')
  assert.equal(r.guestCalls[0]?.request.body?.intent, 'auto')
  assert.equal(r.port.lastReportingFailure(), undefined)
})

test('G08: 签发始终不回执时等待有上限，本轮判 guest-credential，且测速启动不受影响', async () => {
  const r = guestRig({ kind: 'unavailable', confirmGuestRound: true, issueNeverArrives: true })
  await setImmediate()

  let measured = false
  const reporting = roundReporting(r, { onStart: () => measured = true })
  const round = reporting.startRound()
  // 起测同步开始，没有被签发拖住。
  assert.equal(measured, true)
  await round.localResult
  assert.equal(round.status().kind, 'ready')

  const dispatched = round.dispatch()
  // 等待上限取「本轮窗口剩余」与「一次 Hub 请求超时」的较小者：这里推进到超时。
  await r.advance(31_000)
  await dispatched
  assert.equal(round.status().kind, 'local-only')
  assert.equal(r.port.lastReportingFailure(), 'guest-credential')
  assert.equal(r.guestCalls.length, 0)
  assert.equal(r.issues.length, 1)
})

test('G09: 凭证池在端口实例内，实例重建后首轮仍在提交时重新签发并上报成功', async () => {
  const first = guestRig({ kind: 'unavailable', confirmGuestRound: true, issue: [credential('guest-token-page-1')] })
  await setImmediate()
  assert.equal((await guestCredential(first.port)).scope.subjectKind, 'guest')
  assert.equal(first.issues.length, 1)

  // 页面重载 / 端口重建：新实例没有任何缓存凭证，但绑定照样可得，提交时重新签发。
  const rebuilt = guestRig({ kind: 'guest', confirmGuestRound: true, issue: [credential('guest-token-page-2')], saves: [appliedReply] })
  await setImmediate()
  const reporting = roundReporting(rebuilt)
  const round = reporting.startRound()
  await round.localResult
  assert.equal(round.status().kind, 'ready', '重建端口后首轮不得再落成本机只存')
  await round.dispatch()
  assert.equal(round.status().kind, 'confirmed')
  assert.equal(rebuilt.issues.length, 1)
  assert.equal(rebuilt.guestCalls[0]?.token, 'guest-token-page-2')
})
