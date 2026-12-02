/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildScoreReport, isScoreReport, scoreReportCapability, scoreReportHidden } from '../../src/features/community/score-report.ts'
import { selectableForUpload } from '../../src/features/history/upload-selection.ts'
import { guestCredentialRequest, guestUploadAvailable, issueGuestCredential } from '../../src/platform/hub/guest-credential.ts'

const BASE = 'https://hub.example.invalid/api/v1/apps/ps-a'
const NOW = 1_800_000_000_000
const RESULT_ID = 'd0000000-0000-4000-8000-000000000003'

function response(status: number, body?: unknown, headers: Record<string, string> = {}): HubHttpResponse {
  return { status, body, headers: { 'X-Request-Id': 'test', 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers } }
}

function transport(next: HubHttpResponse | Error) {
  const calls: unknown[] = []
  return {
    calls,
    requestOnce(request: unknown) {
      calls.push(request)
      return {
        result: next instanceof Error ? Promise.reject(next) : Promise.resolve(next),
        cancel() {},
      }
    },
  }
}

test('游客凭证请求是匿名 POST、无正文、无账号头', () => {
  const request = guestCredentialRequest(BASE)
  assert.equal(request.method, 'POST')
  assert.equal(request.url, `${BASE}/precision-speed/results/guest-credentials`)
  assert.deepEqual(request.headers, { 'Cache-Control': 'no-store' })
  assert.equal(request.body, undefined)
  assert.deepEqual([request.cache, request.redirect, request.retries, request.credentials], ['no-store', 'error', 0, 'omit'])
})

test('游客凭证 404 降级为端点不存在，不重试', async () => {
  const f = transport(response(404, { code: 'not_found', message: 'x', details: null }))
  const outcome = await issueGuestCredential(f, BASE, NOW).result
  assert.deepEqual(outcome, { kind: 'absent' })
  assert.equal(guestUploadAvailable(outcome), false)
  // 单次请求，不重试。
  assert.equal(f.calls.length, 1)
})

test('游客凭证 501 视为能力未交付，同样隐藏上传入口', async () => {
  const f = transport(response(501, { code: 'not_implemented', message: 'x', details: null }))
  const outcome = await issueGuestCredential(f, BASE, NOW).result
  assert.deepEqual(outcome, { kind: 'not-implemented' })
  assert.equal(guestUploadAvailable(outcome), false)
})

test('游客凭证 201 返回令牌与到期时间；过期或畸形正文按协议异常', async () => {
  const issued = transport(response(201, { guestToken: 'opaque-token', expiresAtMs: NOW + 86_400_000 }))
  const outcome = await issueGuestCredential(issued, BASE, NOW).result
  assert.deepEqual(outcome, { kind: 'issued', credential: { guestToken: 'opaque-token', expiresAtMs: NOW + 86_400_000 } })
  assert.equal(guestUploadAvailable(outcome), true)

  for (const body of [
    { guestToken: 'opaque-token', expiresAtMs: NOW },
    { guestToken: '', expiresAtMs: NOW + 1 },
    { guestToken: 'opaque-token' },
    null,
  ]) {
    const f = transport(response(201, body))
    assert.deepEqual(await issueGuestCredential(f, BASE, NOW).result, { kind: 'protocol' }, JSON.stringify(body))
  }
})

test('游客凭证 429 带 Retry-After 秒数；503 为依赖不可用；传输失败为 unavailable', async () => {
  const limited = transport(response(429, { code: 'too_many_requests', message: 'x', details: null }, { 'Retry-After': '7' }))
  assert.deepEqual(await issueGuestCredential(limited, BASE, NOW).result, { kind: 'rate-limited', retryAfterSeconds: 7 })

  const down = transport(response(503, { code: 'service_unavailable', message: 'x', details: null }))
  assert.deepEqual(await issueGuestCredential(down, BASE, NOW).result, { kind: 'unavailable' })

  const broken = transport(new Error('network'))
  assert.deepEqual(await issueGuestCredential(broken, BASE, NOW).result, { kind: 'unavailable' })
})

test('scoreReport 形状：resultId 是 UUID v4，expectedRevision 是不透明令牌', () => {
  assert.deepEqual(buildScoreReport(RESULT_ID, 'rev-1'), { resultId: RESULT_ID, expectedRevision: 'rev-1' })
  assert.equal(buildScoreReport('not-a-uuid', 'rev-1'), undefined)
  assert.equal(buildScoreReport(RESULT_ID, ''), undefined)
  assert.equal(isScoreReport({ resultId: RESULT_ID, expectedRevision: 'rev-1' }), true)
  assert.equal(isScoreReport({ resultId: RESULT_ID, expectedRevision: 'rev-1', extra: 1 }), false)
})

test('scoreReport 能力：501 未交付，旧 422 + issues[field=scoreReport] 同样隐藏', () => {
  assert.equal(scoreReportCapability(501, { code: 'not_implemented', message: 'x', details: null }), 'not-implemented')
  assert.equal(scoreReportCapability(422, {
    code: 'invalid_input',
    message: 'x',
    details: { issues: [{ field: 'scoreReport', reason: 'unsupported' }] },
  }), 'not-implemented')
  assert.equal(scoreReportCapability(422, {
    code: 'invalid_input',
    message: 'x',
    details: { issues: [{ field: 'title', reason: 'invalid' }] },
  }), 'available')
  assert.equal(scoreReportCapability(201, { postId: 'p1' }), 'available')
  assert.equal(scoreReportHidden('not-implemented'), true)
  assert.equal(scoreReportHidden('available'), false)
})

test('选择列表不展示超过提交窗的记录，按完成时间倒序', () => {
  const records = [
    { resultId: 'a', resultRevision: 'r1', completedAtMs: NOW - 1_000, retainedUntilMs: NOW + 1_000 },
    // 已过保留期。
    { resultId: 'b', resultRevision: 'r2', completedAtMs: NOW - 3_000, retainedUntilMs: NOW },
    { resultId: 'c', resultRevision: 'r3', completedAtMs: NOW - 500, retainedUntilMs: NOW + 500 },
    // 没有可用的结果版本。
    { resultId: 'd', resultRevision: '', completedAtMs: NOW - 100, retainedUntilMs: NOW + 100 },
  ]
  assert.deepEqual(selectableForUpload(records, NOW).map(record => record.resultId), ['c', 'a'])
})
