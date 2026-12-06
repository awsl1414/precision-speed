import type { OwnResultsFailure } from '../../src/features/history/hub-results-contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeOwnResultsResponse,
  PUBLICATION_WINDOW_MS,
  readClaimApplied,
  readClaimPreview,
  readDeleteReceiptResult,
  readPrivateResult,
  readPublicationChange,
  readPublicationPreview,
  readReceipt,
  readResultsPage,
} from '../../src/features/history/hub-results-contract.ts'
import {
  claimPreview,
  claimReceipt,
  clone,
  COMPLETED_AT,
  deleteReceipt,
  errorBody,
  jsonHeaders,
  NOW,
  privateResult,
  PUBLICATION_ID,
  publicationPreview,
  publicationReceipt,
  publicItem,
  published,
  RESULT_ID,
  resultsPage,
  withdrawn,
} from './fixture.ts'

function failureOf<T>(result: { ok: true, value: T } | { ok: false, error: OwnResultsFailure }): OwnResultsFailure {
  assert.equal(result.ok, false)
  return (result as { ok: false, error: OwnResultsFailure }).error
}

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { status, headers: { ...jsonHeaders, ...headers }, body }
}

test('列表页接受规范 DTO 并忽略相容新增字段；未知/缺字段按协议异常拒绝', () => {
  const page = resultsPage([{ ...privateResult(), futureField: 'accepted' }], 'next-1')
  assert.deepEqual(readResultsPage(clone(page), NOW)?.items[0]?.resultId, RESULT_ID)
  assert.equal(readResultsPage({ ...page, items: [{ ...privateResult(), resultRevision: '' }] }, NOW), undefined)
  assert.equal(readResultsPage({ ...page, items: [{ ...privateResult(), resultRevision: 3 }] }, NOW), undefined)
  assert.equal(readResultsPage({ ...page, items: 'nope' }, NOW), undefined)
  assert.equal(readResultsPage({ ...page, nextCursor: 3 }, NOW), undefined)
  assert.equal(readResultsPage({ ...page, asOfMs: -1 }, NOW), undefined)
})

test('私存 DTO 严格核对 resultRevision 与 retainedUntilMs：到期等号立即断读', () => {
  assert.ok(readPrivateResult(privateResult(), NOW))
  const retainedUntilMs = COMPLETED_AT + 1209600000
  assert.equal(readPrivateResult(privateResult({ retainedUntilMs }), retainedUntilMs), undefined)
  assert.equal(readPrivateResult(privateResult({ retainedUntilMs }), retainedUntilMs - 1)?.retainedUntilMs, retainedUntilMs)
  assert.equal(readPrivateResult(privateResult({ retainedUntilMs: COMPLETED_AT + 1 }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ savedAtMs: NOW, retainedUntilMs: NOW - 1 }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ resultRevision: 'x'.repeat(129) }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ comparisonKey: ' ' }), NOW), undefined)
})

test('公开事实与 168 小时固定截止和同版令牌一致；冲突组合不猜默认值', () => {
  assert.equal(readPrivateResult(privateResult({ publication: published() }), NOW)?.publication.state, 'published')
  assert.equal(readPrivateResult(privateResult({ publication: { ...published(), expiresAtMs: NOW + 10 } }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ publication: { ...published(), publicationRevision: null } }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ publication: { ...published(), publicationId: null } }), NOW), undefined)
  assert.equal(readPrivateResult(privateResult({ publication: { state: 'published', publicationId: null, publicationRevision: null, expiresAtMs: null } }), NOW), undefined)
  // 已到期仍声称 published 是协议异常，而不是继续展示旧公开期。
  assert.equal(readPrivateResult(privateResult({ publication: { ...published(), expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS } }), COMPLETED_AT + PUBLICATION_WINDOW_MS), undefined)
  assert.equal(readPrivateResult(privateResult({ publication: { ...withdrawn(), expiresAtMs: COMPLETED_AT } }), NOW), undefined)
})

test('重复 resultId 的整页视为协议异常，不静默去重', () => {
  const page = resultsPage([privateResult(), privateResult()])
  assert.equal(readResultsPage(clone(page), NOW), undefined)
  assert.equal(readResultsPage(resultsPage([privateResult(), privateResult({ resultId: 'd0000000-0000-4000-8000-000000000006' })]), NOW)?.items.length, 2)
})

test('404 与 503 分开：未知不降为不存在，依赖故障不提示盲重试成功', () => {
  assert.equal(failureOf(decodeOwnResultsResponse(response(404, errorBody('not_found')), [200])).code, 'NOT_FOUND')
  assert.equal(failureOf(decodeOwnResultsResponse(response(503, errorBody('service_unavailable')), [200])).code, 'UNAVAILABLE')
  assert.equal(failureOf(decodeOwnResultsResponse(response(500, errorBody('internal_error')), [200])).code, 'UNAVAILABLE')
  assert.equal(failureOf(decodeOwnResultsResponse(response(409, errorBody('revision_conflict')), [200])).code, 'CONFLICT')
  assert.equal(failureOf(decodeOwnResultsResponse(response(422, errorBody('invalid_input')), [200])).code, 'INVALID')
  assert.equal(failureOf(decodeOwnResultsResponse(response(403, errorBody('leaderboard_disabled')), [200])).code, 'LEADERBOARD_DISABLED')
  assert.equal(failureOf(decodeOwnResultsResponse(response(403, errorBody('comparison_disabled')), [200])).code, 'COMPARISON_DISABLED')
  // 旧 consent_required 已随 Hub 合同删除；未知 403 不能当作需授权。
  assert.equal(failureOf(decodeOwnResultsResponse(response(403, errorBody('consent_required')), [200])).code, 'PROTOCOL')
})

test('501 not_implemented 归为未实现能力：既不是依赖故障，也不是协议异常', () => {
  const error = failureOf(decodeOwnResultsResponse(response(501, errorBody('not_implemented')), [200]))
  assert.equal(error.code, 'NOT_IMPLEMENTED')
  assert.equal(error.retryable, false)
  assert.equal(error.status, 501)
  // 同状态码的其它码仍是协议异常，不因数字相近而合流。
  assert.equal(failureOf(decodeOwnResultsResponse(response(501, errorBody('other_code')), [200])).code, 'PROTOCOL')
})

test('401 只在合同挑战时归为需认证；畸形 401 与缺 no-store 都算协议异常', () => {
  const challenge = response(401, errorBody('unauthorized'), { 'www-authenticate': 'Bearer' })
  assert.equal(failureOf(decodeOwnResultsResponse(challenge, [200])).code, 'AUTH_REQUIRED')
  assert.equal(failureOf(decodeOwnResultsResponse(response(401, errorBody('unauthorized')), [200])).code, 'PROTOCOL')
  const { 'cache-control': _cache, ...withoutCache } = { ...jsonHeaders }
  assert.equal(failureOf(decodeOwnResultsResponse({ status: 200, headers: withoutCache, body: resultsPage() }, [200])).code, 'PROTOCOL')
  // 状态层只核对响应元数据；DTO 形状由各操作解析器把关，见 client 用例。
  assert.equal(decodeOwnResultsResponse({ status: 200, headers: jsonHeaders, body: 'text' }, [200]).ok, true)
})

test('429 需要正秒 Retry-After，响应状态与错误码必须成对', () => {
  const limited = failureOf(decodeOwnResultsResponse(response(429, errorBody('too_many_requests'), { 'retry-after': '3' }), [200]))
  assert.deepEqual(limited, { code: 'RATE_LIMITED', retryable: true, status: 429, retryAfterSeconds: 3 })
  assert.equal(failureOf(decodeOwnResultsResponse(response(429, errorBody('too_many_requests')), [200])).code, 'PROTOCOL')
  assert.equal(failureOf(decodeOwnResultsResponse(response(503, errorBody('not_found')), [200])).code, 'PROTOCOL')
  assert.equal(failureOf(decodeOwnResultsResponse(response(404, errorBody('not_found'), {}), [200])).code, 'NOT_FOUND')
})

test('上榜预览：可发布不要求已有公开项，已公开时给齐当前公开项并保持固定截止', () => {
  // 首次上榜：公开投影还没有这条，`publicItem` 为空，`eligible` 独立说明这次能否公开。
  const first = readPublicationPreview(publicationPreview(), RESULT_ID, NOW)
  assert.equal(first?.eligible, true)
  assert.equal(first?.publicItem, null)
  assert.equal(first?.expiresAtMs, COMPLETED_AT + PUBLICATION_WINDOW_MS)
  assert.equal(readPublicationPreview(publicationPreview({ eligible: false }), RESULT_ID, NOW)?.eligible, false)
  // 已公开：预览带当前公开项，其截止必须与预览截止一致。
  const live = readPublicationPreview(publicationPreview({ state: 'published', publicItem: publicItem() }), RESULT_ID, NOW)
  assert.equal(live?.publicItem?.publicationId, PUBLICATION_ID)
  assert.equal(readPublicationPreview(publicationPreview({ resultId: 'd0000000-0000-4000-8000-000000000007' }), RESULT_ID, NOW), undefined)
  // 预览截止与公开字段的固定截止必须一致，不同就是新版本，不能沿用旧确认。
  const shifted = publicationPreview({ state: 'published', publicItem: publicItem(), expiresAtMs: NOW + 1 })
  assert.equal(readPublicationPreview(shifted, RESULT_ID, NOW), undefined)
  const mismatched = publicationPreview({ publicItem: publicItem({ expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS + 1 }) })
  assert.equal(readPublicationPreview(mismatched, RESULT_ID, NOW), undefined)
  const leaked = publicationPreview({ publicItem: publicItem({ source: 'userShared' }) })
  assert.equal(readPublicationPreview(leaked, RESULT_ID, NOW), undefined)
  assert.equal(readPublicationPreview(publicationPreview({ publicItem: publicItem({ expiresAtMs: COMPLETED_AT + 1000 }) }), RESULT_ID, NOW), undefined)
})

test('撤回预览只认已公开版本；撤回/发布回执必须绑定原 resultId 与令牌', () => {
  assert.equal(readPublicationPreview(publicationPreview({ state: 'published', eligible: false, publicItem: null }), RESULT_ID, NOW)?.publicationRevision, 'fixture-publication-rev-9')
  const change = readPublicationChange(publicationReceipt('unpublish').result, RESULT_ID, NOW)
  assert.equal(change?.state, 'withdrawn')
  assert.equal(readPublicationChange(publicationReceipt('publish').result, 'd0000000-0000-4000-8000-000000000007', NOW), undefined)
  assert.equal(readPublicationChange({ ...publicationReceipt('publish').result, publicationRevision: '' }, RESULT_ID, NOW), undefined)
})

test('认领预览只接受本人请求的那一条，令牌与留存截止必须有效', () => {
  assert.equal(readClaimPreview(claimPreview(), RESULT_ID, NOW)?.claimToken, 'fixture-claim-token-1')
  assert.equal(readClaimPreview(claimPreview({ resultId: 'd0000000-0000-4000-8000-000000000007' }), RESULT_ID, NOW), undefined)
  assert.equal(readClaimPreview(claimPreview({ expiresAtMs: NOW }), RESULT_ID, NOW), undefined)
  assert.equal(readClaimPreview(claimPreview({ retainedUntilMs: NOW - 1 }), RESULT_ID, NOW), undefined)
  assert.equal(readClaimPreview(claimPreview({ claimToken: '' }), RESULT_ID, NOW), undefined)
  assert.equal(readClaimPreview(claimPreview({ summary: { ...claimPreview().summary, latencyMs: -1 } }), RESULT_ID, NOW), undefined)
  assert.equal(readClaimApplied(claimReceipt().result, RESULT_ID, NOW)?.resultRevision, 'fixture-result-rev-claimed')
})

test('回执：unresolved 不推断未写，原动作与原键不符即拒绝', () => {
  const unresolved = readReceipt({ action: 'delete', key: deleteReceipt().key, outcome: 'unresolved' }, 'delete', deleteReceipt().key)
  assert.deepEqual(unresolved, { action: 'delete', key: deleteReceipt().key, outcome: 'unresolved' })
  assert.equal(readReceipt({ ...deleteReceipt(), key: 'd0000000-0000-4000-8000-000000000009' }, 'delete', deleteReceipt().key), undefined)
  assert.equal(readReceipt({ ...deleteReceipt(), action: 'unpublish' }, 'delete', deleteReceipt().key), undefined)
  assert.equal(readReceipt({ action: 'delete', key: deleteReceipt().key, outcome: 'applied' }, 'delete', deleteReceipt().key), undefined)
  assert.equal(readReceipt(deleteReceipt(), 'delete', deleteReceipt().key)?.outcome, 'applied')
  assert.equal(readDeleteReceiptResult({ resultId: 'd0000000-0000-4000-8000-000000000007' }, RESULT_ID), undefined)
  assert.deepEqual(readDeleteReceiptResult({ resultId: RESULT_ID }, RESULT_ID), { resultId: RESULT_ID })
  assert.equal(readReceipt({ ...claimReceipt() }, 'claim', claimReceipt().key)?.outcome, 'applied')
})
