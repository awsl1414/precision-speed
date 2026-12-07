import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import type { SaveBody, SaveOperation } from '../../src/features/result-reporting/contracts.ts'
import type { GuestCredentialTransport } from '../../src/platform/hub/guest-credential.ts'
import type { GuestConfirmation } from '../../src/platform/hub/index.ts'
import type { HubResultsPort } from '../../src/platform/hub/results-port.ts'
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import type { TrustedReporting } from '../../src/platform/speed-test/reporting.ts'
import type { WechatReportingSources } from '../../src/platform/wechat/reporting-port.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWechatReportingPort } from '../../src/platform/wechat/reporting-port.ts'

// 这一组只验证「上报为什么没发生」这件事：授权被拒或出站失败时，端口必须留下可分类的原因，
// 否则结果区只能显示「没有保存回执」，用户与排查者都无法判断下一步该做什么。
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

interface GuestOptions {
  readonly decision?: () => GuestConfirmation
  readonly issueStatus?: number
}

function rig(options: {
  readonly kind?: 'guest' | 'member' | 'unavailable'
  readonly guest?: GuestOptions | false
  readonly memberScope?: (scope: OwnResultsScope) => OwnResultsScope | undefined
  readonly expiresInMs?: number
  readonly save?: () => Promise<never>
} = {}) {
  const now = NOW
  const credentialInstance = Object.freeze({})
  const continuity = Object.freeze({})
  let kind: 'guest' | 'member' | 'unavailable' = options.kind ?? 'member'
  const listeners = new Set<() => void>()

  const session: OwnResultsSessionPort = {
    current(): OwnResultsScope | undefined {
      if (kind !== 'member') {
        return undefined
      }
      const scope: OwnResultsScope = {
        deployment: DEPLOYMENT,
        apiTarget: RESULTS_BASE,
        appId: APP_ID,
        subjectId: MEMBER,
        credentialInstance,
        continuity,
        claim: false,
      }
      return options.memberScope ? options.memberScope(scope) : scope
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
    requestOnce() {
      return {
        result: Promise.resolve<HubHttpResponse>({
          status: options.guest && options.guest.issueStatus ? options.guest.issueStatus : 201,
          headers: {},
          body: {
            guestToken: 'guest-token-1',
            expiresAtMs: NOW + 3_600_000,
          },
        }),
        cancel() {},
      }
    },
  }

  const results: HubResultsPort = {
    appBase: RESULTS_BASE,
    environment: DEPLOYMENT,
    current: () => kind === 'member'
      ? Object.freeze({ kind: 'member' as const, generation: 1, userId: MEMBER })
      : Object.freeze({ kind, generation: kind === 'unavailable' ? 1 : 2 }),
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    credentialExpiresAtMs: () => kind === 'member' ? now + (options.expiresInMs ?? CREDENTIAL_TTL_MS) : undefined,
    requestOnce() {
      return {
        result: options.save ? options.save() : Promise.resolve<HubHttpResponse>({ status: 201, headers: {}, body: {} }),
        cancel() {},
      }
    },
    requestAsGuest() {
      return {
        result: options.save ? options.save() : Promise.resolve<HubHttpResponse>({ status: 201, headers: {}, body: {} }),
        cancel() {},
      }
    },
  }

  const randomBytes = new Uint8Array(64)
  for (let index = 0; index < 16; index++) {
    randomBytes[index] = index
  }
  const sources: WechatReportingSources = {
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
    ...(options.guest !== false
      ? {
          guest: {
            issue,
            confirmGuestRound: () => {
              const decision = options.guest?.decision?.()
              if (decision?.ok) {
                kind = 'guest'
                for (const listener of listeners) {
                  listener()
                }
              }
              return decision ?? { ok: false, reason: 'already-set' }
            },
          },
        }
      : {}),
  }
  const port: TrustedReporting = createWechatReportingPort(sources)
  return {
    port,
    sources,
    setKind: (next: 'guest' | 'member' | 'unavailable') => {
      kind = next
    },
  }
}

function operation(scope: ReportingAuthorizationScope, roundId = ROUND_ID): SaveOperation {
  return Object.freeze({ scope, roundId, authorizeSend: () => true })
}

type ReportingAuthorizationScope = ReturnType<TrustedReporting['readAuthorization']> extends infer A
  ? A extends { readonly scope: infer S } ? S : never
  : never

function body(): SaveBody {
  return Object.freeze({ summary: SUMMARY, intent: 'auto' as const })
}

test('没有游客出口时给出 no-community：上报功能不存在，不是「这轮恰好没登录」', () => {
  const { port } = rig({ kind: 'unavailable', guest: false })
  assert.equal(port.readAuthorization(), undefined)
  assert.equal(port.lastReportingFailure(), 'no-community')
})

test('内核拒绝游客确认时把原因原样交回，不再只剩一句 undefined', () => {
  const unavailable = rig({ kind: 'unavailable', guest: { decision: () => ({ ok: false, reason: 'unavailable' }) } })
  assert.equal(unavailable.port.readAuthorization(), undefined)
  assert.equal(unavailable.port.lastReportingFailure(), 'unavailable')

  const noCommunity = rig({ kind: 'unavailable', guest: { decision: () => ({ ok: false, reason: 'no-community' }) } })
  assert.equal(noCommunity.port.readAuthorization(), undefined)
  assert.equal(noCommunity.port.lastReportingFailure(), 'no-community')
})

test('确认结果已经是目标状态但快照仍不可用时按未登录处理', () => {
  const { port } = rig({ kind: 'unavailable', guest: { decision: () => ({ ok: false, reason: 'already-set' }) } })
  assert.equal(port.readAuthorization(), undefined)
  assert.equal(port.lastReportingFailure(), 'signed-out')
})

test('成员凭证过期与作用域不符分别给 credential-expired 与 scope-mismatch', () => {
  const expired = rig({ kind: 'member', expiresInMs: -1 })
  assert.equal(expired.port.readAuthorization(), undefined)
  assert.equal(expired.port.lastReportingFailure(), 'credential-expired')

  const mismatched = rig({
    kind: 'member',
    memberScope: scope => ({ ...scope, subjectId: 'another-member' }),
  })
  assert.equal(mismatched.port.readAuthorization(), undefined)
  assert.equal(mismatched.port.lastReportingFailure(), 'scope-mismatch')
})

test('游客凭证签发中给 guest-pending，签发完成后同一读取即给出授权并清掉原因', async () => {
  const { port } = rig({ kind: 'unavailable', guest: { decision: () => ({ ok: true }) } })
  assert.equal(port.readAuthorization(), undefined, '首轮来不及上报')
  assert.equal(port.lastReportingFailure(), 'guest-pending')
  await new Promise<void>(resolve => setImmediate(resolve))

  const authorization = port.readAuthorization()
  assert.ok(authorization, '凭证签发后必须能给出游客授权')
  assert.equal(authorization.scope.subjectKind, 'guest')
  assert.equal(port.lastReportingFailure(), undefined, '授权成功要清掉上一次授权阶段的原因')
})

test('已授权但出站失败时给 network，且随后的授权复核不会抹掉它', async () => {
  const { port } = rig({
    kind: 'member',
    save: () => Promise.reject(new Error('socket hang up')),
  })
  const authorization = port.readAuthorization()
  assert.ok(authorization)
  assert.equal(port.lastReportingFailure(), undefined)

  await assert.rejects(port.save(operation(authorization.scope), body()), /reporting egress failed/)
  assert.equal(port.lastReportingFailure(), 'network')

  // 成绩核心在出站失败后还会再读一次授权（复核窗口）：那次成功不能把网络失败改写成「没有原因」。
  assert.ok(port.readAuthorization())
  assert.equal(port.lastReportingFailure(), 'network')
})

test('成员路径成功时不留原因', () => {
  const { port } = rig({ kind: 'member' })
  assert.ok(port.readAuthorization())
  assert.equal(port.lastReportingFailure(), undefined)
})
