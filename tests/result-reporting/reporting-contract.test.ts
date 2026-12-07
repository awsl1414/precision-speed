import type { MeasurementRun, QualifiedCompletion, ReportingBinding, ReportingCredential, ReportingFailureKind, ReportingPorts, SaveBody, SaveOperation, ScopedResponse, Summary } from '../../src/features/result-reporting/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSaveBody } from '../../src/features/result-reporting/contracts.ts'
import { createOriginalRoundReporting } from '../../src/features/result-reporting/original-round.ts'
import { scopedResultsRequest } from '../../src/platform/hub/results-port.ts'

// 本文件不依赖冻结候选夹具：这里只验证上报正文与远端关闭保存时的业务状态。
// 使用固定合成值，覆盖 consentRevision 已从 Hub 合同删除后的发送与回执分支。
const COMPLETED_AT = 1_796_083_199_000
const STARTED_AT = COMPLETED_AT - 2_000
const ROUND_ID = 'd0000000-0000-4000-8000-000000000001'
const RESULT_ID = 'd0000000-0000-4000-8000-000000000003'
const POLICY = { expiresAtMs: STARTED_AT + 86_400_000, maxSubmitAgeMs: 3_600_000, receiptWindowMs: 604_800_000 }
const REGISTRATION = { maxDownloadBps: 1_000_000_000, maxUploadBps: 1_000_000_000, maxLatencyMs: 5_000 }
const SUMMARY: Summary = {
  nodeId: 'fixture-site-a',
  methodId: 'fixture-method-a',
  completedAtMs: COMPLETED_AT,
  downloadBps: 512_000,
  uploadBps: 1_024_000,
  latencyMs: 28,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const result = new Promise<T>((done) => {
    resolve = done
  })
  return { result, resolve }
}

function harness(options: Partial<ReportingPorts> = {}) {
  let now = STARTED_AT
  // 夹具同时给出身份与凭证：绑定在起测捕获，凭证在提交解析。
  const binding: ReportingBinding = {
    deployment: 'fixture',
    apiTarget: 'fixture-target',
    appId: '00000000-0000-4000-8000-000000000001',
    subjectKind: 'guest',
    subjectId: 'A',
    policy: { maxSubmitAgeMs: POLICY.maxSubmitAgeMs, receiptWindowMs: POLICY.receiptWindowMs },
  }
  const authorization: ReportingCredential = {
    scope: {
      deployment: 'fixture',
      apiTarget: 'fixture-target',
      appId: '00000000-0000-4000-8000-000000000001',
      subjectKind: 'guest',
      subjectId: 'A',
      credentialInstance: {},
      continuity: {},
    },
    credentialExpiresAtMs: POLICY.expiresAtMs,
  }
  const fact = (generation: QualifiedCompletion['generation']): QualifiedCompletion => ({
    kind: 'qualified',
    generation,
    nodeId: SUMMARY.nodeId,
    methodId: SUMMARY.methodId,
    completedAtMs: SUMMARY.completedAtMs,
    download: { bytes: 64_000, elapsedMs: 1_000 },
    upload: { bytes: 128_000, elapsedMs: 1_000 },
    latencyMs: 27.5,
  })
  const completion = deferred<QualifiedCompletion | { readonly kind: 'not-qualified' }>()
  let generation: QualifiedCompletion['generation'] | undefined
  const response = deferred<ScopedResponse>()
  const writes: { operation: SaveOperation, body: SaveBody }[] = []
  const reads: SaveOperation[] = []
  // 成绩核心放弃本轮时交回的原因分类：它直接决定结果区的用户文案，所以要看得到。
  const failures: { kind: ReportingFailureKind, stage: 'authorization' | 'outbound' }[] = []
  // 模拟端口内部已经有了一个更具体的原因（未登录、凭证过期等）。
  let recordedFailure: ReportingFailureKind | undefined
  const receipt = {
    action: 'save',
    key: ROUND_ID,
    outcome: 'applied',
    appliedAtMs: COMPLETED_AT,
    result: { resultId: RESULT_ID, resultRevision: 'fixture-result-1', retainedUntilMs: COMPLETED_AT + 86_400_000, comparisonKey: 'fixture-comparison-key' },
  }
  const reporter = createOriginalRoundReporting({
    now: () => now,
    readBinding: () => binding,
    async resolveCredential() {
      return now < authorization.credentialExpiresAtMs ? authorization : undefined
    },
    createSecureUuidV4: () => ROUND_ID,
    readSaveRegistration: () => REGISTRATION,
    startMeasurement(next): MeasurementRun {
      generation = next
      now = COMPLETED_AT
      return { result: completion.result, cancel() {} }
    },
    async save(operation, body) {
      if (!operation.authorizeSend(authorization)) {
        throw new Error('blocked')
      }
      writes.push({ operation, body })
      return response.result
    },
    async readSaveReceipt(operation) {
      if (!operation.authorizeSend(authorization)) {
        throw new Error('blocked')
      }
      reads.push(operation)
      return { scope: authorization.scope, status: 200, body: receipt }
    },
    // 端口自己记的原因：`recordFailure` 与内部记账共用这一格，`readFailure` 读它。
    recordFailure(kind, stage) {
      failures.push({ kind, stage })
      recordedFailure = kind
    },
    readFailure: () => recordedFailure,
    ...options,
  })
  return {
    authorization,
    // 暴露起测时的身份绑定：用例要构造「同一轮里主体或登录状态变了」的场景。
    binding,
    reporter,
    writes,
    reads,
    failures,
    /** 模拟端口内部已经记过一个更具体的原因（不出现在 failures 里）。 */
    portRecorded(kind: ReportingFailureKind) {
      recordedFailure = kind
    },
    response,
    receipt,
    complete() {
      assert.ok(generation, 'measurement must have started')
      completion.resolve(fact(generation))
    },
    notQualified() {
      completion.resolve({ kind: 'not-qualified' })
    },
  }
}

test('保存正文只有 summary 与 intent：旧 consentRevision 不再构造，也不会出站', async () => {
  assert.equal(isSaveBody({ summary: SUMMARY, intent: 'auto' }), true)
  assert.equal(isSaveBody({ summary: SUMMARY }), true)
  assert.equal(isSaveBody({ summary: SUMMARY, intent: 'explicit' }), true)
  // 非法 intent 与旧合同正文必须被本端拒绝。
  assert.equal(isSaveBody({ summary: SUMMARY, intent: 'manual' }), false)
  assert.equal(isSaveBody({ summary: SUMMARY, consentRevision: 'fixture-consent-1' }), false)
  assert.equal(isSaveBody({ consentRevision: 'fixture-consent-1' }), false)
  assert.equal(isSaveBody({ summary: { ...SUMMARY, extra: 1 } }), false)
  assert.equal(isSaveBody({ summary: { ...SUMMARY, downloadBps: 0 } }), false)

  const h = harness()
  const round = h.reporter.startRound()
  h.complete()
  assert.deepEqual(await round.localResult, SUMMARY)
  assert.equal(round.status().kind, 'ready')
  const writing = round.dispatch()
  await Promise.resolve()
  assert.equal(h.writes.length, 1)
  // 测速结束的自动上报固定用 `auto`；`explicit` 只用于历史里手动选择上传。
  assert.deepEqual(h.writes[0]?.body, { summary: SUMMARY, intent: 'auto' })
  assert.deepEqual(Object.keys(h.writes[0]?.body ?? {}), ['summary', 'intent'])
  h.response.resolve({ scope: h.authorization.scope, status: 201, body: h.receipt })
  await writing
  assert.equal(round.status().kind, 'confirmed')
})

test('远端未开启成绩保存：保存 200 且 outcome 为 disabled，展示 disabled 而非已保存', async () => {
  const h = harness()
  const round = h.reporter.startRound()
  h.complete()
  assert.deepEqual(await round.localResult, SUMMARY)
  const writing = round.dispatch()
  h.response.resolve({ scope: h.authorization.scope, status: 200, body: { outcome: 'disabled' } })
  await writing
  assert.equal(round.status().kind, 'disabled')
  assert.equal(h.writes.length, 1)
  // 关闭不是未确认：不查回执，也不重复发送。
  await round.checkReceipt()
  assert.deepEqual(h.reads, [])
  await round.dispatch()
  assert.equal(h.writes.length, 1)
  // 页面查询状态时仍保持 disabled，不会退化成正常回执。
  assert.deepEqual(round.status(), { kind: 'disabled' })
})

test('disabled 之外的非合同 200 正文仍是未知，不冒充已保存', async () => {
  for (const body of [{ outcome: 'disabled', extra: true }, { outcome: 'ignored' }, null, 'disabled']) {
    const h = harness()
    const round = h.reporter.startRound()
    h.complete()
    await round.localResult
    const writing = round.dispatch()
    h.response.resolve({ scope: h.authorization.scope, status: 200, body })
    await writing
    assert.equal(round.status().kind, 'pending')
  }
})

// 用户级上报开关已按 D-01 删除：客户端不再有读写层，本人成绩出口也不得放行对应路由。
// 如果将来有人重新引入主体级开关，这条用例会先失败，提醒同步规格。
test('本人成绩出口不再放行 reporting 开关路由与回执动作', () => {
  const base = 'https://hub.example.invalid/api/v1/apps/ps-a'
  const results = `${base}/precision-speed/me/results`
  const binding = { pathPrefix: '/precision-speed', access: () => 'member' as const }
  const actionKey = 'd0000000-0000-4000-8000-000000000002'
  const rejected = [
    { method: 'GET' as const, path: `${results}/reporting`, headers: { 'Cache-Control': 'no-store' } },
    { method: 'PUT' as const, path: `${results}/reporting`, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': actionKey }, body: { enabled: true } },
    { method: 'GET' as const, path: `${results}/receipts/reporting/${actionKey}`, headers: { 'Cache-Control': 'no-store' } },
  ]
  for (const request of rejected) {
    assert.equal(scopedResultsRequest(base, '/precision-speed', binding, 'member', request), undefined, `${request.method} ${request.path}`)
  }
  // 保存回执仍走同一出口，删除 reporting 动作未误伤 save。
  assert.ok(scopedResultsRequest(base, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: `${results}/receipts/save/${ROUND_ID}`,
    headers: { 'Cache-Control': 'no-store' },
  }))
})

/*
 * 「身份不再匹配」要按用户能执行的下一步分开：
 * - 同一成员被换成另一个成员（真换号）→ `scope-mismatch`，下一步切回原账号；
 * - 登录状态本身变了（游客→成员、重新登录）→ `session-renewed`，下一步重新测速。
 * 实测里用户是「游客起测、测完才登录」，旧代码把它说成「测速过程中切换了账号」——
 * 他没换号，只是刚登录，所以这条必须分开。
 *
 * 两条只看分类与是否出站：本机读数仍按设计保留（`localResult` 会给出 summary），
 * 不能用 `localResult === undefined` 判断上报是否被放弃。
 */
test('游客起测、测速后登录：记 session-renewed，不误报成换号', async () => {
  const h = harness()
  // 起测时是游客，判定时已是同一账号的成员会话（用户刚登录）。
  let subjectKind: 'guest' | 'member' = 'guest'
  const signedIn = harness({
    readBinding: () => ({ ...h.binding, subjectKind, subjectId: subjectKind === 'guest' ? 'GUEST' : 'A' }),
  })
  const round = signedIn.reporter.startRound()
  subjectKind = 'member'
  signedIn.complete()
  assert.ok(await round.localResult, '本机读数仍要保住')
  await round.dispatch()
  assert.deepEqual(signedIn.failures, [{ kind: 'session-renewed', stage: 'authorization' }])
  assert.equal(signedIn.writes.length, 0)
})

test('测速期间换成另一个成员：记 scope-mismatch', async () => {
  const h = harness()
  // 起测时主体 'A'，判定时主体 'B'：这才是真的换号。
  let subjectId = 'A'
  const switched = harness({ readBinding: () => ({ ...h.binding, subjectId }) })
  const round = switched.reporter.startRound()
  subjectId = 'B'
  switched.complete()
  await round.localResult
  await round.dispatch()
  assert.deepEqual(switched.failures, [{ kind: 'scope-mismatch', stage: 'authorization' }])
  assert.equal(switched.writes.length, 0)
})

test('会话作废且身份真的读不回来时，记 session-renewed 而非静默放弃', async () => {
  // 退出/401 之后 `readBinding` 已经拿不到身份，端口也没留下具体原因：
  // 这时必须补一个分类，否则用户只看到「没有保存回执」。
  let available = true
  const h = harness({ readBinding: () => (available ? h.binding : undefined) })
  const round = h.reporter.startRound()
  available = false
  h.reporter.invalidateAuthorization()
  h.complete()
  await round.localResult
  await round.dispatch()
  assert.deepEqual(h.failures, [{ kind: 'session-renewed', stage: 'authorization' }])
  assert.equal(h.writes.length, 0)
})

/*
 * B1：同一成员的会话换代（重新登录、凭证刷新）不再作废本轮。
 * 成绩本来就属于同一个人，登录态刷新不该让一轮读数白测；归属仍按起测捕获的绑定核。
 * B2（游客起测→途中登录）不在此列：`subjectKind` 变了，仍必须放弃——否则用户会拿到
 * 一张认领不了的成绩（`claim: false` 的结构性原因）。
 */
test('B1：同一成员途中重新登录，按捕获的绑定继续保存', async () => {
  const h = harness()
  const round = h.reporter.startRound()
  h.reporter.invalidateAuthorization()
  h.complete()
  assert.ok(await round.localResult, '本机读数仍要保住')
  const writing = round.dispatch()
  await Promise.resolve()
  assert.equal(h.writes.length, 1, '会话换代不应阻止出站')
  // 归属仍按起测捕获的绑定：主体是 'A'，不是任何事后身份。
  assert.equal(h.writes[0]?.operation.binding.subjectId, h.binding.subjectId)
  h.response.resolve({ scope: h.authorization.scope, status: 201, body: h.receipt })
  await writing
  assert.equal(round.status().kind, 'confirmed')
  assert.deepEqual(h.failures, [])
})

test('B2：游客起测途中登录仍放弃，并记 session-renewed', async () => {
  // 基础绑定取默认装配的那份，避免臆造字段。
  const base = harness().binding
  let kind: 'guest' | 'member' = 'guest'
  const h = harness({
    readBinding: () => ({ ...base, subjectKind: kind, subjectId: kind === 'guest' ? 'GUEST' : 'A' }),
  })
  const round = h.reporter.startRound()
  kind = 'member'
  h.complete()
  await round.localResult
  await round.dispatch()
  assert.deepEqual(h.failures, [{ kind: 'session-renewed', stage: 'authorization' }])
  assert.equal(h.writes.length, 0, '游客→成员不能偷偷按 B1 处理')
})

test('请求没被端口放行发出且端口没记原因时，兜底记 outbound/unavailable', async () => {
  // 端口在 authorizeSend 之外拒绝（出口缺失、内核关停）：什么都没记。
  // 不兜底的话这一轮就只剩「没有保存回执」，用户无从判断。
  const h = harness({
    save: async () => {
      throw new Error('egress refused')
    },
  })
  const round = h.reporter.startRound()
  h.complete()
  await round.localResult
  await round.dispatch()
  assert.deepEqual(h.failures, [{ kind: 'unavailable', stage: 'outbound' }])
  assert.equal(h.writes.length, 0)
})

test('端口已记更具体原因时，兜底不覆盖它', async () => {
  // 端口在 authorizeSend 里已经记过 credential-expired 并拒绝出站。
  // 兜底若再写 unavailable，就会把「重新登录」这条下一步盖掉。
  const h = harness({
    save: async () => {
      throw new Error('blocked')
    },
  })
  h.portRecorded('credential-expired')
  const round = h.reporter.startRound()
  h.complete()
  await round.localResult
  await round.dispatch()
  assert.deepEqual(h.failures, [])
})
