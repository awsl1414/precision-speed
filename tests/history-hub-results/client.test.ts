/* eslint-disable test/no-import-node-test -- 与历史和排行契约使用同一 Node 运行器。 */
import type { OwnResultsScope } from '../../src/features/history/hub-results-client.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOwnResultsClient } from '../../src/features/history/hub-results-client.ts'
import { bindHubHistoryResults, hubHistoryResults, onHubHistoryResultsChange } from '../../src/features/history/hub-results-runtime.ts'
import {
  ACTION_KEY,
  APP_ID,
  APP_KEY,
  claimPreview,
  claimReceipt,
  COMPLETED_AT,
  createHost,
  deleteReceipt,
  ENVIRONMENT,
  errorBody,
  NOW,
  ORIGIN,
  privateResult,
  publicationPreview,
  publicationReceipt,
  RESULT_ID,
  resultsPage,
  RETENTION_MS,
  REVISION,
  SECOND_ACTION_KEY,
  summary,
  tick,
} from './fixture.ts'

function client(host: ReturnType<typeof createHost>, overrides: Record<string, unknown> = {}) {
  return createOwnResultsClient({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: host.port,
    now: () => 1796083200000,
    ...overrides,
  })
}

function scopeOf(host: ReturnType<typeof createHost>): OwnResultsScope {
  const scope = host.scope()
  assert.ok(scope)
  return scope
}

test('无合格绑定：零请求、零登录，所有操作直接报告远端不可用', async () => {
  const host = createHost()
  for (const bad of [
    { origin: 'http://hub.example.invalid' },
    { origin: 'https://hub.example.invalid/path' },
    { origin: 'https://hub.example.invalid', app: 'Bad App' },
    { origin: 'https://hub.example.invalid', environment: '' },
  ]) {
    const clientUnderTest = client(host, bad)
    assert.equal(clientUnderTest.available, false)
    const listed = await clientUnderTest.list(scopeOf(host)).result
    assert.equal(listed.ok, false)
    assert.equal((listed as { error: { code: string } }).error.code, 'UNAVAILABLE')
  }
  assert.deepEqual(host.calls, [])
})

test('列表使用 limit 默认 20、no-store 与编码游标，响应经过严格 DTO 校验', async () => {
  const host = createHost()
  const instance = client(host)
  const first = instance.list(scopeOf(host))
  const [call] = host.calls
  assert.equal(call.request.method, 'GET')
  assert.equal(call.request.path, `${ORIGIN}/api/v1/apps/${APP_KEY}/precision-speed/me/results`)
  assert.deepEqual(call.request.query, [['limit', '20']])
  assert.equal(call.request.headers?.['Cache-Control'], 'no-store')
  call.reply(resultsPage([privateResult()], 'cursor one'))
  const page = await first.result
  assert.equal(page.ok, true)
  assert.equal(page.ok && page.value.nextCursor, 'cursor one')

  const second = instance.list(scopeOf(host), { cursor: 'cursor one' })
  assert.deepEqual(host.calls[1].request.query, [['limit', '20'], ['cursor', 'cursor one']])
  host.calls[1].reply(resultsPage([], null))
  assert.equal((await second.result).ok, true)

  const broken = instance.list(scopeOf(host))
  host.calls[2].reply({ items: [{ ...privateResult(), resultRevision: '' }], nextCursor: null, asOfMs: 1796083200000 })
  const failed = await broken.result
  assert.equal(failed.ok, false)
  assert.equal((failed as { error: { code: string } }).error.code, 'PROTOCOL')
})

test('非法入参在发出请求前就拒绝：resultId、limit、游标与令牌', async () => {
  const host = createHost()
  const instance = client(host)
  const scope = scopeOf(host)
  for (const task of [
    instance.list(scope, { limit: 0 }),
    instance.list(scope, { limit: 51 }),
    instance.list(scope, { cursor: '' }),
    instance.get(scope, 'not-a-uuid'),
    instance.remove(scope, RESULT_ID, { resultRevision: '', actionKey: ACTION_KEY }),
    instance.remove(scope, RESULT_ID, { resultRevision: 'rev-1', actionKey: 'not-a-key' }),
    instance.publish(scope, RESULT_ID, { publicationRevision: 'rev-1', actionKey: 'x' }),
    instance.receipt(scope, 'delete', ''),
  ]) {
    const result = await task.result
    assert.equal(result.ok, false)
    assert.equal((result as { error: { code: string } }).error.code, 'INVALID')
  }
  assert.deepEqual(host.calls, [])
})

test('详情 404 与 503 分开报告；404 不降为不存在以外的任何状态', async () => {
  const host = createHost()
  const instance = client(host)
  assert.equal(instance.available, true)
  const missing = instance.get(scopeOf(host), RESULT_ID)
  assert.equal(host.calls[0].request.path, `${ORIGIN}/api/v1/apps/${APP_KEY}/precision-speed/me/results/${RESULT_ID}`)
  host.calls[0].reply(errorBody('not_found'), 404)
  const missingResult = await missing.result
  assert.equal(missingResult.ok, false)
  assert.equal((missingResult as { error: { code: string } }).error.code, 'NOT_FOUND')

  const down = instance.get(scopeOf(host), RESULT_ID)
  host.calls[1].reply(errorBody('service_unavailable'), 503)
  const downResult = await down.result
  assert.equal(downResult.ok, false)
  assert.equal((downResult as { error: { code: string } }).error.code, 'UNAVAILABLE')

  const malformed = instance.get(scopeOf(host), RESULT_ID)
  host.calls[2].reply({ resultId: RESULT_ID }, 200)
  assert.equal((await malformed.result).ok, false)
})

test('远端删除带 X-Expected-Result-Revision 与动作键，回执必须绑定同一结果与原键', async () => {
  const host = createHost()
  const instance = client(host)
  const task = instance.remove(scopeOf(host), RESULT_ID, { resultRevision: privateResult().resultRevision, actionKey: ACTION_KEY })
  const [call] = host.calls
  assert.equal(call.request.method, 'DELETE')
  assert.equal(call.request.headers?.['X-Expected-Result-Revision'], privateResult().resultRevision)
  assert.equal(call.request.headers?.['Idempotency-Key'], ACTION_KEY)
  call.reply(deleteReceipt())
  assert.deepEqual(await task.result, { ok: true, value: { resultId: RESULT_ID } })

  const mismatched = instance.remove(scopeOf(host), RESULT_ID, { resultRevision: privateResult().resultRevision, actionKey: ACTION_KEY })
  host.calls[1].reply({ ...deleteReceipt(), key: SECOND_ACTION_KEY })
  assert.equal((await mismatched.result).ok, false)

  const unresolved = instance.remove(scopeOf(host), RESULT_ID, { resultRevision: privateResult().resultRevision, actionKey: ACTION_KEY })
  host.calls[2].reply({ action: 'delete', key: ACTION_KEY, outcome: 'unresolved' })
  assert.equal((await unresolved.result).ok, false)
})

test('上榜预览只读，不发布；确认上榜用 expectedPublicationRevision 与动作键', async () => {
  const host = createHost()
  const instance = client(host)
  const preview = instance.publicationPreview(scopeOf(host), RESULT_ID)
  assert.equal(host.calls[0].request.method, 'GET')
  assert.match(host.calls[0].request.path, /\/publication-preview$/)
  host.calls[0].reply(publicationPreview())
  assert.equal((await preview.result).ok, true)
  assert.equal(host.calls.length, 1)

  const publish = instance.publish(scopeOf(host), RESULT_ID, { publicationRevision: 'fixture-publication-rev-9', actionKey: ACTION_KEY })
  const [call] = host.calls.slice(1)
  assert.equal(call.request.method, 'PUT')
  assert.deepEqual(call.request.body, { expectedPublicationRevision: 'fixture-publication-rev-9' })
  assert.equal(call.request.headers?.['Idempotency-Key'], ACTION_KEY)
  call.reply(publicationReceipt('publish'))
  const applied = await publish.result
  assert.equal(applied.ok, true)
  assert.equal(applied.ok && applied.value.state, 'published')

  const withdraw = instance.withdraw(scopeOf(host), RESULT_ID, { publicationRevision: 'fixture-publication-rev-9', actionKey: ACTION_KEY })
  const [withdrawCall] = host.calls.slice(2)
  assert.equal(withdrawCall.request.method, 'DELETE')
  assert.equal(withdrawCall.request.headers?.['X-Expected-Publication-Revision'], 'fixture-publication-rev-9')
  withdrawCall.reply(publicationReceipt('unpublish'))
  const withdrawn = await withdraw.result
  assert.equal(withdrawn.ok && withdrawn.value.state, 'withdrawn')
})

test('认领需要双证：缺游客证据时不发请求，也不改用单证重试', async () => {
  const host = createHost()
  const instance = client(host)
  const preview = await instance.claimPreviews(scopeOf(host), RESULT_ID).result
  assert.equal(preview.ok, false)
  assert.equal((preview as { error: { code: string } }).error.code, 'AUTH_REQUIRED')
  assert.deepEqual(host.calls, [])

  const claim = await instance.claim(scopeOf(host), RESULT_ID, { claimToken: 'token', actionKey: ACTION_KEY }).result
  assert.equal((claim as { error: { code: string } }).error.code, 'AUTH_REQUIRED')
  assert.deepEqual(host.calls, [])
})

test('认领预览与确认分别走 claim-previews 和 claim，且只发一条', async () => {
  const host = createHost({ claim: true })
  const instance = client(host)
  const preview = instance.claimPreviews(scopeOf(host), RESULT_ID)
  assert.equal(host.calls[0].request.method, 'POST')
  assert.match(host.calls[0].request.path, /\/claim-previews$/)
  assert.equal(host.calls[0].request.body, undefined)
  host.calls[0].reply(claimPreview(), 201)
  const reviewed = await preview.result
  assert.equal(reviewed.ok && reviewed.value.claimToken, 'fixture-claim-token-1')

  const claim = instance.claim(scopeOf(host), RESULT_ID, { claimToken: 'fixture-claim-token-1', actionKey: ACTION_KEY })
  assert.equal(host.calls[1].request.method, 'PUT')
  assert.deepEqual(host.calls[1].request.body, { claimToken: 'fixture-claim-token-1' })
  host.calls[1].reply(claimReceipt())
  const applied = await claim.result
  assert.equal(applied.ok && applied.value.resultRevision, 'fixture-result-rev-claimed')
})

test('回执只在原动作与原键内查询；unresolved 原样返回', async () => {
  const host = createHost()
  const instance = client(host)
  const task = instance.receipt(scopeOf(host), 'delete', ACTION_KEY)
  assert.equal(host.calls[0].request.path, `${ORIGIN}/api/v1/apps/${APP_KEY}/precision-speed/me/results/receipts/delete/${ACTION_KEY}`)
  host.calls[0].reply({ action: 'delete', key: ACTION_KEY, outcome: 'unresolved' })
  const result = await task.result
  assert.equal(result.ok && result.value.outcome, 'unresolved')

  const mismatched = instance.receipt(scopeOf(host), 'delete', ACTION_KEY)
  host.calls[1].reply({ ...deleteReceipt(), key: SECOND_ACTION_KEY })
  const failed = await mismatched.result
  assert.equal(failed.ok, false)
  assert.equal((failed as { error: { code: string } }).error.code, 'PROTOCOL')
})

test('换号前后不串：旧作用域在发出前即被拒绝，迟到响应不落到新账号', async () => {
  const host = createHost()
  const instance = client(host)
  const stale = scopeOf(host)
  host.change({ newCredential: true })
  const rejected = await instance.list(stale).result
  assert.equal(rejected.ok, false)
  assert.equal((rejected as { error: { code: string } }).error.code, 'SESSION_CHANGED')
  assert.deepEqual(host.calls, [])

  const inFlight = instance.list(scopeOf(host))
  assert.equal(host.calls.length, 1)
  host.change({ newCredential: true })
  host.calls[0].reply(resultsPage())
  const late = await inFlight.result
  assert.equal(late.ok, false)
  assert.equal((late as { error: { code: string } }).error.code, 'SESSION_CHANGED')
})

test('取消在途任务：结算为 CANCELLED 且转发到宿主端口', async () => {
  const host = createHost()
  const instance = client(host)
  const task = instance.list(scopeOf(host))
  task.cancel()
  const result = await task.result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'CANCELLED')
  assert.equal(host.cancellations.length, 1)
})

test('响应元数据缺失按协议异常处理，不采用无法校验的正文', async () => {
  const host = createHost()
  const instance = client(host)
  const task = instance.list(scopeOf(host))
  host.calls[0].reply(resultsPage(), 200, { 'cache-control': 'max-age=60' })
  const result = await task.result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'PROTOCOL')
})

test('受信绑定替换时销毁旧客户端、取消在途任务并通知页面清除旧部署状态', async () => {
  const first = createHost()
  const second = createHost({ subject: 'aabbccdd-1234-4321-a123-00000000000f' })
  let notified = 0
  const stop = onHubHistoryResultsChange(() => {
    notified++
  })
  const unbind = bindHubHistoryResults({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: first.port,
    createActionKey: () => ACTION_KEY,
  })
  assert.equal(hubHistoryResults.available(), true)
  assert.equal(hubHistoryResults.scope()?.appId, APP_ID)
  const inFlight = hubHistoryResults.list()
  assert.equal(first.calls.length, 1)
  unbind()
  const cancelled = await inFlight.result
  assert.equal(cancelled.ok, false)
  assert.equal((cancelled as { error: { code: string } }).error.code, 'CANCELLED')
  assert.equal(hubHistoryResults.available(), false)
  assert.equal(first.cancellations.length, 1)

  const unbound = await hubHistoryResults.list().result
  assert.equal((unbound as { error: { code: string } }).error.code, 'UNAVAILABLE')
  assert.deepEqual(second.calls, [])

  const stopSecond = bindHubHistoryResults({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: second.port,
    createActionKey: () => SECOND_ACTION_KEY,
  })
  assert.equal(hubHistoryResults.createActionKey(), SECOND_ACTION_KEY)
  await tick()
  assert.ok(notified >= 2)
  stopSecond()
  stop()
})

test('动作键只接受宿主安全随机源签发的规范小写 UUID v4', () => {
  const host = createHost()
  const unbind = bindHubHistoryResults({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: host.port,
    createActionKey: () => 'NOT-A-UUID',
  })
  assert.equal(hubHistoryResults.createActionKey(), undefined)
  unbind()
  const unbindCrash = bindHubHistoryResults({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: host.port,
    createActionKey: () => {
      throw new Error('no secure random')
    },
  })
  assert.equal(hubHistoryResults.createActionKey(), undefined)
  unbindCrash()
})

test('保存用路径上的 resultId 作幂等键，正文带 intent，成功解析成 applied 回执', async () => {
  const host = createHost()
  const instance = client(host)
  const scope = scopeOf(host)
  const task = instance.save(scope, RESULT_ID, { summary: summary(), intent: 'auto' })
  const [call] = host.calls
  assert.equal(call.request.method, 'PUT')
  assert.equal(call.request.path, `${ORIGIN}/api/v1/apps/${APP_KEY}/precision-speed/me/results/${RESULT_ID}`)
  assert.equal(call.request.headers?.['Content-Type'], 'application/json')
  // 保存不要求也不携带 Idempotency-Key：路径上的 resultId 就是幂等键。
  assert.equal(call.request.headers?.['Idempotency-Key'], undefined)
  assert.deepEqual(call.request.body, { summary: summary(), intent: 'auto' })
  call.reply({
    outcome: 'applied',
    action: 'save',
    key: RESULT_ID,
    appliedAtMs: NOW,
    result: {
      resultId: RESULT_ID,
      resultRevision: REVISION,
      retainedUntilMs: COMPLETED_AT + RETENTION_MS,
      comparisonKey: 'fixture-comparison-key',
    },
  })
  const saved = await task.result
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.ok && saved.value, {
    outcome: 'applied',
    result: {
      resultId: RESULT_ID,
      resultRevision: REVISION,
      retainedUntilMs: COMPLETED_AT + RETENTION_MS,
      comparisonKey: 'fixture-comparison-key',
    },
  })
})

test('保存 disabled 是部署未接收本轮上报，不是失败；非法 intent 与坏正文零流量', async () => {
  const host = createHost()
  const instance = client(host)
  const scope = scopeOf(host)
  const task = instance.save(scope, RESULT_ID, { summary: summary(), intent: 'explicit' })
  const [call] = host.calls
  assert.deepEqual(call.request.body, { summary: summary(), intent: 'explicit' })
  call.reply({ outcome: 'disabled', action: 'save', key: RESULT_ID })
  assert.deepEqual(await task.result, { ok: true, value: { outcome: 'disabled' } })

  const count = host.calls.length
  const invalid = await instance.save(scope, RESULT_ID, { summary: summary(), intent: 'manual' as never }).result
  assert.equal(invalid.ok, false)
  assert.equal((invalid as { error: { code: string } }).error.code, 'INVALID')
  assert.equal(host.calls.length, count)
})
