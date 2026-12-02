/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createReportingPreferenceClient } from '../../src/features/result-reporting/preference.ts'
import { createHubReportingPreferencePort } from '../../src/platform/hub/reporting-preference.ts'
import { scopedResultsRequest } from '../../src/platform/hub/results-port.ts'

const ORIGIN = 'https://hub.example.invalid'
const APP = 'ps-a'
const BASE = `${ORIGIN}/api/v1/apps/${APP}`
const RESULTS = `${BASE}/precision-speed/me/results`
const MEMBER = 'aabbccdd-1234-4321-a123-000000000001'
const ACTION_KEY = 'd0000000-0000-4000-8000-000000000002'
const ACTION_KEY_B = 'd0000000-0000-4000-8000-000000000004'

interface Response { readonly status: number, readonly headers: Readonly<Record<string, string>>, readonly body?: unknown }

function scope(): OwnResultsScope {
  return Object.freeze({
    deployment: 'fixture-deploy',
    apiTarget: BASE,
    appId: '00000000-0000-4000-8000-000000000001',
    subjectId: MEMBER,
    credentialInstance: {},
    continuity: {},
    claim: false,
  })
}

function response(status: number, body?: unknown): Response {
  return { status, headers: { 'x-request-id': 'fixture', 'cache-control': 'no-store', 'content-type': 'application/json' }, body }
}

function harness(replies: Response[] = []) {
  const requests: { method: string, path: string, headers?: Readonly<Record<string, string>>, body?: unknown }[] = []
  const member = scope()
  const session: OwnResultsSessionPort = {
    current: () => member,
    onChange: () => () => {},
    requestOnce(_expected, request) {
      requests.push(request)
      const reply = replies.shift()
      assert.ok(reply, 'unexpected request')
      return { result: Promise.resolve(reply), cancel() {} }
    },
  }
  const port = createHubReportingPreferencePort({
    appBase: BASE,
    environment: 'fixture-deploy',
    current: () => ({ kind: 'member', generation: 1, userId: MEMBER }),
    onChange: () => () => {},
    requestOnce: session.requestOnce,
  })
  return { port, requests, session }
}

test('开关读取走本人成绩出口，只接受严格的 {enabled}', async () => {
  const ok = harness([response(200, { enabled: false })])
  const read = await ok.port.read().result
  assert.deepEqual(read, { ok: true, value: { enabled: false } })
  assert.equal(ok.requests[0]?.method, 'GET')
  assert.equal(ok.requests[0]?.path, `${RESULTS}/reporting`)
  assert.equal(ok.requests[0]?.headers?.['Cache-Control'], 'no-store')

  // 缺字段或多余字段都无法确认开关，按协议异常处理，不猜默认开启。
  for (const body of [{}, { enabled: 'true' }, { enabled: true, extra: 1 }, null]) {
    const bad = harness([response(200, body)])
    const result = await bad.port.read().result
    assert.equal(result.ok, false)
    assert.equal((result as { error: { kind: string } }).error.kind, 'protocol')
  }
})

test('PUT 开关带动作键与 JSON 正文，回执按原动作键解析', async () => {
  const h = harness([response(200, {
    action: 'reporting',
    key: ACTION_KEY,
    outcome: 'applied',
    appliedAtMs: 1_796_083_200_000,
    result: { enabled: false },
  })])
  const change = await h.port.set(false, ACTION_KEY).result
  assert.equal(change.ok, true)
  assert.deepEqual(change.ok && change.value, { kind: 'applied', preference: { enabled: false }, appliedAtMs: 1_796_083_200_000 })
  const [request] = h.requests
  assert.equal(request?.method, 'PUT')
  assert.deepEqual(request?.body, { enabled: false })
  assert.equal(request?.headers?.['Idempotency-Key'], ACTION_KEY)
  assert.equal(request?.headers?.['Content-Type'], 'application/json')

  // 回执动作或键不符都是协议异常，不能当成已应用。
  const mismatch = harness([response(200, { action: 'save', key: ACTION_KEY, outcome: 'applied', appliedAtMs: 1, result: { enabled: false } })])
  const failed = await mismatch.port.set(true, ACTION_KEY).result
  assert.equal(failed.ok, false)
  assert.equal((failed as { error: { kind: string } }).error.kind, 'protocol')
})

test('关闭回执可被 unresolved 表达；写入失败不自动重开', async () => {
  const unresolved = harness([response(200, { action: 'reporting', key: ACTION_KEY, outcome: 'unresolved' })])
  const result = await unresolved.port.set(true, ACTION_KEY).result
  assert.deepEqual(result, { ok: true, value: { kind: 'unresolved' } })

  const failed = harness([response(503, { code: 'service_unavailable', message: 'x', details: null })])
  const error = await failed.port.set(false, ACTION_KEY).result
  assert.equal(error.ok, false)
})

test('消费层：写入后锁存动作键，check 只沿原键查证；失败不自动重开', async () => {
  const h = harness([
    response(503, { code: 'service_unavailable', message: 'x', details: null }),
    response(200, { action: 'reporting', key: ACTION_KEY, outcome: 'applied', appliedAtMs: 5, result: { enabled: false } }),
  ])
  const client = createReportingPreferenceClient({ port: h.port, createActionKey: () => ACTION_KEY })
  assert.equal(client.available, true)
  const first = await client.set(false)
  assert.deepEqual(first, { kind: 'failed', reason: 'unavailable' })
  assert.deepEqual(client.pending(), { enabled: false, actionKey: ACTION_KEY })
  // 查证只按原动作键发 GET，不重新 PUT。
  const checked = await client.check()
  assert.deepEqual(checked, { kind: 'applied', enabled: false })
  assert.equal(h.requests[1]?.method, 'GET')
  assert.equal(h.requests[1]?.path, `${RESULTS}/receipts/reporting/${ACTION_KEY}`)
  assert.equal(client.pending(), undefined)
  assert.equal(h.requests.filter(request => request.method === 'PUT').length, 1)
})

test('消费层：无端口或动作键不可用时显式不可用，不伪造默认开启', async () => {
  const unavailable = createReportingPreferenceClient({ port: undefined, createActionKey: () => ACTION_KEY })
  assert.equal(unavailable.available, false)
  assert.deepEqual(await unavailable.read(), { kind: 'failed', reason: 'unavailable' })
  assert.deepEqual(await unavailable.set(true), { kind: 'failed', reason: 'unavailable' })

  const h = harness()
  const noKey = createReportingPreferenceClient({ port: h.port, createActionKey: () => undefined })
  assert.deepEqual(await noKey.set(false), { kind: 'failed', reason: 'unavailable' })
  assert.deepEqual(h.requests, [])
})

test('results-port 只放行 GET/PUT reporting 与 reporting 回执动作', () => {
  const binding = { pathPrefix: '/precision-speed', access: () => 'member' as const }
  const read = scopedResultsRequest(BASE, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: `${RESULTS}/reporting`,
    headers: { 'Cache-Control': 'no-store' },
  })
  assert.ok(read)
  assert.equal(read.url, `${RESULTS}/reporting`)

  const write = scopedResultsRequest(BASE, '/precision-speed', binding, 'member', {
    method: 'PUT',
    path: `${RESULTS}/reporting`,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': ACTION_KEY },
    body: { enabled: true },
  })
  assert.ok(write)
  assert.deepEqual(write.body, { enabled: true })

  const receipt = scopedResultsRequest(BASE, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: `${RESULTS}/receipts/reporting/${ACTION_KEY}`,
    headers: { 'Cache-Control': 'no-store' },
  })
  assert.ok(receipt)

  const rejected = [
    // 开关只允许 GET/PUT。
    { method: 'POST' as const, path: `${RESULTS}/reporting`, headers: { 'Cache-Control': 'no-store' } },
    // 旧 consent 回执动作已删除。
    { method: 'GET' as const, path: `${RESULTS}/receipts/consent-grant/${ACTION_KEY}`, headers: { 'Cache-Control': 'no-store' } },
    // 开关写入必须是 JSON 正文。
    { method: 'PUT' as const, path: `${RESULTS}/reporting`, headers: { 'Cache-Control': 'no-store', 'Idempotency-Key': ACTION_KEY } },
    // 任意 reporting 子路径都不开放。
    { method: 'GET' as const, path: `${RESULTS}/reporting/extra`, headers: { 'Cache-Control': 'no-store' } },
  ]
  for (const request of rejected) {
    assert.equal(scopedResultsRequest(BASE, '/precision-speed', binding, 'member', request), undefined, `${request.method} ${request.path}`)
  }
  // 动作键去重：不相关的键不能借用报告回执路径。
  assert.ok(scopedResultsRequest(BASE, '/precision-speed', binding, 'member', {
    method: 'GET',
    path: `${RESULTS}/receipts/reporting/${ACTION_KEY_B}`,
    headers: { 'Cache-Control': 'no-store' },
  }))
})
