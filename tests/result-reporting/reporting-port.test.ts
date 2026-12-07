import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import type { ReportingBinding, ReportingCredential, SaveBody, SaveOperation } from '../../src/features/result-reporting/contracts.ts'
import type { V1Completion } from '../../src/features/speed-test/home/v1-round.ts'
import type { HubResultsPort, HubResultsRequest } from '../../src/platform/hub/results-port.ts'
import type { TrustedReporting } from '../../src/platform/speed-test/reporting.ts'
import type { WechatReportingSources } from '../../src/platform/wechat/reporting-port.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { REPORTING_READING_LIMITS } from '../../src/platform/speed-test/reporting.ts'
import { createWechatReportingPort } from '../../src/platform/wechat/reporting-port.ts'

// 本文件只用合成身份与合成成绩出口：验证微信装配把首页要求的端口真的接到 Hub 成绩出口上，
// 不访问 Hub、站点或真机。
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const result = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { result, resolve, reject }
}

function rig(overrides: Partial<WechatReportingSources> = {}) {
  let now = NOW
  const credentialInstance = Object.freeze({})
  const continuity = Object.freeze({})
  let member: string | undefined = MEMBER
  const listeners = new Set<() => void>()
  const requests: HubResultsRequest[] = []
  const reply = deferred<{ status: number, body?: unknown }>()
  const session: OwnResultsSessionPort = {
    current() {
      return member
        ? {
            deployment: DEPLOYMENT,
            apiTarget: RESULTS_BASE,
            appId: APP_ID,
            subjectId: member,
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
      throw new Error('reporting port must use the results port, not the history session')
    },
  }
  const results: HubResultsPort = {
    appBase: RESULTS_BASE,
    environment: DEPLOYMENT,
    current: () => member
      ? Object.freeze({ kind: 'member' as const, generation: 1, userId: member })
      : Object.freeze({ kind: 'unavailable' as const, generation: 0 }),
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    credentialExpiresAtMs: () => member ? now + CREDENTIAL_TTL_MS : undefined,
    requestOnce(snapshot, request) {
      assert.equal(snapshot.kind, 'member')
      requests.push(request)
      return {
        result: reply.result.then(response => ({ status: response.status, headers: {}, ...(response.body !== undefined ? { body: response.body } : {}) })),
        cancel() {},
      }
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
    ...overrides,
  })
  return {
    port,
    requests,
    reply,
    sessionScope: () => session.current() as OwnResultsScope,
    setNow: (next: number) => now = next,
    signOut() {
      member = undefined
      for (const listener of listeners) {
        listener()
      }
    },
    invalidateCredential() {
      member = MEMBER
      for (const listener of listeners) {
        listener()
      }
    },
    listenerCount: () => listeners.size,
  }
}

function operation(binding: ReportingBinding, roundId = ROUND_ID): SaveOperation {
  return Object.freeze({ binding, roundId, deadlineMs: NOW + POLICY.maxSubmitAgeMs, authorizeSend: () => true })
}

function bindingOf(port: TrustedReporting): ReportingBinding {
  const binding = port.readBinding()
  assert.ok(binding, 'binding must be available for the signed-in member')
  return binding
}

async function credentialOf(port: TrustedReporting, binding: ReportingBinding): Promise<ReportingCredential> {
  const credential = await port.resolveCredential(binding, NOW + POLICY.maxSubmitAgeMs)
  assert.ok(credential, 'credential must be resolvable for the signed-in member')
  return credential
}

function completion(overrides: Partial<V1Completion> = {}): V1Completion {
  return Object.freeze({
    snapshotVersion: 'snapshot-1',
    measurementRound: 'hub-local-1',
    endpointFingerprint: 'fingerprint-1',
    nodeId: 'fixture-site-a',
    nodeLabel: '测试节点 A',
    networkType: 'wifi' as const,
    completedAtMs: NOW - 1_000,
    latencyMs: 28,
    download: Object.freeze({ bytes: 64_000, elapsedMs: 1_000, limited: false }),
    upload: Object.freeze({ bytes: 128_000, elapsedMs: 1_000, limited: false }),
    ...overrides,
  })
}

test('P01: 起测只捕获身份绑定，凭证在提交时按同一份绑定解析', async () => {
  const r = rig()
  // 起测不碰凭证：绑定只有身份与政策窗。
  assert.deepEqual(bindingOf(r.port), {
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    appId: APP_ID,
    subjectKind: 'member',
    subjectId: MEMBER,
    policy: { maxSubmitAgeMs: POLICY.maxSubmitAgeMs, receiptWindowMs: POLICY.receiptWindowMs },
  })

  const credential = await credentialOf(r.port, bindingOf(r.port))
  assert.deepEqual(credential.scope, {
    deployment: DEPLOYMENT,
    apiTarget: ORIGIN,
    appId: APP_ID,
    subjectKind: 'member',
    subjectId: MEMBER,
    credentialInstance: r.sessionScope().credentialInstance,
    continuity: r.sessionScope().continuity,
  })
  // 凭证有效期只取会话给出的到期时刻，不由本端推测。
  assert.equal(credential.credentialExpiresAtMs, NOW + CREDENTIAL_TTL_MS)
  // 两枚引用标记是进程内无秘密的对象，不是 token 或摘要。
  assert.equal(typeof credential.scope.credentialInstance, 'object')
  assert.equal(typeof credential.scope.continuity, 'object')
})

test('P01: 没有成员快照或没有可信凭证到期时给不出绑定或凭证', async () => {
  const signedOut = rig()
  signedOut.signOut()
  assert.equal(signedOut.port.readBinding(), undefined)

  const noExpiry = rig({ results: {
    appBase: RESULTS_BASE,
    environment: DEPLOYMENT,
    current: () => Object.freeze({ kind: 'member' as const, generation: 1, userId: MEMBER }),
    onChange: () => () => {},
    requestOnce: () => {
      throw new Error('unused')
    },
  } })
  const binding = noExpiry.port.readBinding()
  assert.ok(binding)
  assert.equal(await noExpiry.port.resolveCredential(binding, NOW + POLICY.maxSubmitAgeMs), undefined)
})

test('P01: 保存按精确作用域出站一次，正文是 {summary, intent:"auto"} 且 token 不经本层', async () => {
  const r = rig()
  const binding = bindingOf(r.port)
  const credential = await credentialOf(r.port, binding)
  const sending = r.port.save(operation(binding), { summary: SUMMARY, intent: 'auto' })
  await setImmediate()
  assert.equal(r.requests.length, 1)
  const [request] = r.requests
  assert.ok(request)
  assert.equal(request.method, 'PUT')
  assert.equal(request.path, `${RESULTS_BASE}/precision-speed/me/results/${ROUND_ID}`)
  assert.deepEqual(request.headers, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
  assert.deepEqual(request.body, { summary: SUMMARY, intent: 'auto' })
  assert.deepEqual(Object.keys(request.body ?? {}), ['summary', 'intent'])
  // 页面不再展示节点，但节点标识仍随成绩提交并参与比较口径（界面规格「不展示测速节点」）。
  const submitted = request.body as { summary: { nodeId: string, methodId: string } }
  assert.equal(submitted.summary.nodeId, SUMMARY.nodeId)
  assert.equal(submitted.summary.methodId, SUMMARY.methodId)
  // 该出口不接受动作键：幂等键就是路径上的 roundId。
  assert.equal(request.headers?.['Idempotency-Key'], undefined)

  const receipt = { action: 'save', key: ROUND_ID, outcome: 'applied' }
  r.reply.resolve({ status: 201, body: receipt })
  const response = await sending
  assert.equal(response.status, 201)
  assert.deepEqual(response.body, receipt)
  // 回执归属只用本次出站的凭证作用域，不从响应正文或当前账号抄取。
  assert.deepEqual(response.scope, credential.scope)
})

test('P01: dispatch 的正文非法或作用域已被拒时不出站', async () => {
  const r = rig()
  const binding = bindingOf(r.port)
  const illegal = { summary: SUMMARY, consentRevision: 'legacy' } as unknown as SaveBody
  await assert.rejects(r.port.save(operation(binding), illegal), /reporting body rejected/)
  assert.equal(r.requests.length, 0)

  const refused = Object.freeze({ binding, roundId: ROUND_ID, deadlineMs: NOW + POLICY.maxSubmitAgeMs, authorizeSend: () => false })
  await assert.rejects(r.port.save(refused, { summary: SUMMARY, intent: 'auto' }), /reporting egress refused/)
  assert.equal(r.requests.length, 0)

  // 迟到引用：会话已经退出后，凭证在提交时解析不出来，本轮不得出站。
  r.signOut()
  const after = Object.freeze({ binding, roundId: ROUND_ID, deadlineMs: NOW + POLICY.maxSubmitAgeMs, authorizeSend: () => true })
  await assert.rejects(r.port.save(after, { summary: SUMMARY, intent: 'auto' }), /reporting credential unavailable/)
  assert.equal(r.requests.length, 0)
})

test('P01: 查证只 GET 原 save 回执，不读资源列表', async () => {
  const r = rig()
  const reading = r.port.readSaveReceipt(operation(bindingOf(r.port)))
  await setImmediate()
  assert.equal(r.requests.length, 1)
  const [request] = r.requests
  assert.ok(request)
  assert.equal(request.method, 'GET')
  assert.equal(request.path, `${RESULTS_BASE}/precision-speed/me/results/receipts/save/${ROUND_ID}`)
  assert.deepEqual(request.headers, { 'Cache-Control': 'no-store' })
  assert.equal(request.body, undefined)
  r.reply.resolve({ status: 200, body: { action: 'save', key: ROUND_ID, outcome: 'unresolved' } })
  assert.equal((await reading).status, 200)
})

test('P01: 失效通知来自成绩会话本身（退出、换号、凭证替换）', () => {
  const r = rig()
  let invalidations = 0
  const unbind = r.port.subscribeInvalidation(() => {
    invalidations++
  })
  assert.equal(r.listenerCount(), 1)
  assert.equal(r.port.readBinding() !== undefined, true)
  r.signOut()
  assert.equal(invalidations, 1)
  assert.equal(r.port.readBinding(), undefined)
  r.invalidateCredential()
  assert.equal(invalidations, 2)
  unbind()
  assert.equal(r.listenerCount(), 0)
})

test('P01: 方法与登记只认本装配置的令牌，节点/口径不匹配时不产出', () => {
  const r = rig()
  const binding = bindingOf(r.port)
  assert.deepEqual(r.port.readSaveRegistration(binding, SUMMARY.nodeId, SUMMARY.methodId), REPORTING_READING_LIMITS)
  assert.equal(r.port.readSaveRegistration(binding, SUMMARY.nodeId, 'other-method'), undefined)
  assert.equal(r.port.readSaveRegistration(binding, '', SUMMARY.methodId), undefined)
  assert.equal(r.port.readSaveRegistration({ ...binding, appId: '00000000-0000-4000-8000-000000000002' }, SUMMARY.nodeId, SUMMARY.methodId), undefined)

  assert.equal(r.port.resolveApprovedMethod(binding, completion()), SUMMARY.methodId)
  assert.equal(r.port.resolveApprovedMethod(binding, completion({ endpointFingerprint: '' })), undefined)
  assert.equal(r.port.resolveApprovedMethod(binding, completion({ nodeId: '' })), undefined)
  assert.equal(r.port.resolveApprovedMethod({ ...binding, apiTarget: 'https://other.example.invalid' }, completion()), undefined)
})

test('P01: 安全 UUID 来自宿主随机源，取空后不再借用时间戳或伪随机', async () => {
  const r = rig()
  // 随机源是异步的：池未填好时端口显式返回 undefined，本轮按“没有安全随机源”放弃上报。
  assert.equal(r.port.createSecureUuidV4(), undefined)
  await setImmediate()
  const first = r.port.createSecureUuidV4()
  assert.match(first ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const values = new Set<string>()
  for (let index = 0; index < 4; index++) {
    const next = r.port.createSecureUuidV4()
    if (next) {
      values.add(next)
    }
  }
  for (const value of values) {
    assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  }

  const broken = rig({ random: () => Promise.reject(new Error('no entropy')) })
  assert.equal(broken.port.createSecureUuidV4(), undefined)
  await setImmediate()
  assert.equal(broken.port.createSecureUuidV4(), undefined)
})
