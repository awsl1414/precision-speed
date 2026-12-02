/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bpsToMbps,
  capabilityHidden,
  CONFLICT_KINDS,
  describeError,
  ERROR_CODES,
  ERROR_COPY,
  ERROR_RECOVERY,
  INVALID_INPUT_KINDS,
  isCanonicalIdempotencyKey,
  isPrintableActionKey,
  isSaveIntent,
  probeCapability,
  readContractError,
  readRetryAfterSeconds,
  SERVICE_UNAVAILABLE_KINDS,
} from '../../src/platform/hub/contract.ts'

test('错误码闭集与每个状态码的取值一一对应', () => {
  assert.equal(ERROR_CODES.length, 13)
  // 每个码都有文案与恢复动作，页面不需要自己拼字符串。
  for (const code of ERROR_CODES) {
    assert.equal(typeof ERROR_COPY[code], 'string')
    assert.ok(ERROR_COPY[code].length > 0)
    assert.equal(typeof ERROR_RECOVERY[code], 'string')
  }
})

test('错误信封只接受闭集内的 code；越界状态码或 code 一律拒绝', () => {
  assert.deepEqual(
    readContractError(404, { code: 'not_found', message: 'x', details: null }),
    { code: 'not_found', message: 'x' },
  )
  // 状态码不在表里。
  assert.equal(readContractError(418, { code: 'not_found', message: 'x', details: null }), undefined)
  // code 与状态码不匹配。
  assert.equal(readContractError(404, { code: 'conflict', message: 'x', details: null }), undefined)
  // 旧码不在闭集。
  assert.equal(readContractError(422, { code: 'not_implemented', message: 'x', details: null }), undefined)
  // 缺字段。
  assert.equal(readContractError(404, { code: 'not_found', message: 'x' }), undefined)
})

test('409 必须带 details.kind 且在闭集内', () => {
  for (const kind of CONFLICT_KINDS) {
    assert.deepEqual(
      readContractError(409, { code: 'conflict', message: 'x', details: { kind } }),
      { code: 'conflict', message: 'x', kind },
    )
  }
  assert.equal(readContractError(409, { code: 'conflict', message: 'x', details: null }), undefined)
  assert.equal(readContractError(409, { code: 'conflict', message: 'x', details: { kind: 'made_up' } }), undefined)
})

test('422 有 kind 时须在闭集内，无 kind 时必有非空 issues', () => {
  for (const kind of INVALID_INPUT_KINDS) {
    assert.ok(readContractError(422, { code: 'invalid_input', message: 'x', details: { kind } }))
  }
  assert.equal(readContractError(422, { code: 'invalid_input', message: 'x', details: { kind: 'nope' } }), undefined)
  // 无 kind 且有 issues 合法。
  const withIssues = readContractError(422, {
    code: 'invalid_input',
    message: 'x',
    details: { issues: [{ field: 'summary', reason: 'invalid' }] },
  })
  assert.deepEqual(withIssues?.issues, [{ field: 'summary', reason: 'invalid' }])
  // 无 kind 且 issues 为空必须拒绝。
  assert.equal(readContractError(422, { code: 'invalid_input', message: 'x', details: { issues: [] } }), undefined)
  assert.equal(readContractError(422, { code: 'invalid_input', message: 'x', details: null }), undefined)
  // 查询串问题带 key。
  const query = readContractError(422, {
    code: 'invalid_input',
    message: 'x',
    details: { issues: [{ field: 'query', reason: 'unknown', key: 'environment' }] },
  })
  assert.deepEqual(query?.issues, [{ field: 'query', reason: 'unknown', key: 'environment' }])
})

test('503 的 kind 若出现须在闭集内；content_rejected 属于 422', () => {
  for (const kind of SERVICE_UNAVAILABLE_KINDS) {
    assert.ok(readContractError(503, { code: 'service_unavailable', message: 'x', details: { kind } }))
  }
  assert.equal(readContractError(503, { code: 'service_unavailable', message: 'x', details: { kind: 'other' } }), undefined)
  assert.ok(readContractError(422, { code: 'content_rejected', message: 'x', details: null }))
})

test('describeError 给出契约 1.4 表里的文案与恢复动作', () => {
  assert.deepEqual(describeError({ code: 'unauthorized', message: 'x' }), { text: '请先登录', recovery: 'sign-in' })
  assert.deepEqual(describeError({ code: 'conflict', message: 'x', kind: 'revision_conflict' }), {
    text: '操作与当前状态冲突，请刷新后重试',
    recovery: 'refresh',
  })
  assert.deepEqual(describeError({ code: 'not_implemented', message: 'x' }), { text: '该功能尚未开放', recovery: 'hide-or-disable' })
})

test('Idempotency-Key 只接受规范小写 UUID v4', () => {
  assert.equal(isCanonicalIdempotencyKey('d0000000-0000-4000-8000-000000000002'), true)
  // 大写、非 v4、带花括号、空串都拒绝。
  assert.equal(isCanonicalIdempotencyKey('D0000000-0000-4000-8000-000000000002'), false)
  assert.equal(isCanonicalIdempotencyKey('d0000000-0000-1000-8000-000000000002'), false)
  assert.equal(isCanonicalIdempotencyKey('{d0000000-0000-4000-8000-000000000002}'), false)
  assert.equal(isCanonicalIdempotencyKey('one-action'), false)
  assert.equal(isCanonicalIdempotencyKey(''), false)
})

test('社区动作键白名单是可打印 ASCII，1–128 字节，无首尾空白', () => {
  assert.equal(isPrintableActionKey('action-1'), true)
  assert.equal(isPrintableActionKey(''), false)
  assert.equal(isPrintableActionKey(' pad'), false)
  assert.equal(isPrintableActionKey('x\ny'), false)
  assert.equal(isPrintableActionKey('中文'), false)
  assert.equal(isPrintableActionKey('x'.repeat(129)), false)
})

test('intent 只接受 auto 与 explicit', () => {
  assert.equal(isSaveIntent('auto'), true)
  assert.equal(isSaveIntent('explicit'), true)
  assert.equal(isSaveIntent('manual'), false)
  assert.equal(isSaveIntent(undefined), false)
})

test('能力探测：404 视为端点不存在，501 视为未交付，两者都隐藏入口', () => {
  assert.equal(probeCapability(404), 'absent')
  assert.equal(probeCapability(501), 'not-implemented')
  assert.equal(probeCapability(200), 'available')
  assert.equal(capabilityHidden('absent'), true)
  assert.equal(capabilityHidden('not-implemented'), true)
  assert.equal(capabilityHidden('available'), false)
})

test('Retry-After 只认正秒数', () => {
  assert.equal(readRetryAfterSeconds('3'), 3)
  assert.equal(readRetryAfterSeconds('0'), undefined)
  assert.equal(readRetryAfterSeconds('-1'), undefined)
  assert.equal(readRetryAfterSeconds('1.5'), undefined)
  assert.equal(readRetryAfterSeconds(undefined), undefined)
})

test('读数由 bit/s 换算成 Mbps，展示层只调用这一个换算', () => {
  assert.equal(bpsToMbps(100_000_000), 100)
  assert.equal(bpsToMbps(8_000_000_000), 8000)
  assert.equal(bpsToMbps(0), 0)
})
