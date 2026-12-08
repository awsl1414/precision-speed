import type { ClaimReview, DeleteReview, PublishReview, WithdrawReview } from '../../src/features/history/publication.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindHubHistoryResults, hubHistoryResults } from '../../src/features/history/hub-results-runtime.ts'
import { createSpeedHistory } from '../../src/features/history/index.ts'
import { createHistoryPublicationFlows, publicationActions } from '../../src/features/history/publication.ts'
import {
  ACTION_KEY,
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
  published,
  RESULT_ID,
  resultsPage,
  tick,
  withdrawn as withdrawnPublication,
} from '../history-hub-results/fixture.ts'

function rig(t: { after: (fn: () => void) => void }, options: { claim?: boolean } = {}) {
  const host = createHost({ claim: options.claim })
  let now = NOW
  let key: string | undefined = ACTION_KEY
  const invalid: { kind: string, resultId: string, reason: string }[] = []
  const unbind = bindHubHistoryResults({
    origin: ORIGIN,
    app: APP_KEY,
    environment: ENVIRONMENT,
    session: host.port,
    createActionKey: () => key,
    now: () => now,
  })
  t.after(unbind)
  const flows = createHistoryPublicationFlows({
    results: hubHistoryResults,
    now: () => now,
    onInvalid: event => invalid.push(event),
  })
  return {
    host,
    flows,
    invalid,
    setNow: (value: number) => {
      now = value
    },
    setKey: (value: string | undefined) => {
      key = value
    },
  }
}

function localRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'local-v1-fixture-1',
    source: 'v1-local' as const,
    nodeId: 'fixture-site-a',
    nodeLabel: '合成节点',
    networkType: 'wifi' as const,
    completedAt: COMPLETED_AT,
    latencyMs: 28,
    downloadMbps: 10,
    uploadMbps: 4,
    ...overrides,
  }
}

function localHistory(initial: readonly unknown[] = [localRecord()]) {
  let disk: unknown = initial
  const history = createSpeedHistory({
    read: () => disk,
    write: (records) => {
      disk = JSON.parse(JSON.stringify(records))
    },
  })
  return { history, disk: () => disk }
}

test('预览上榜只发一次只读预览，不自动上榜', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].request.method, 'GET')
  assert.match(host.calls[0].request.path, /\/publication-preview$/)
  host.calls[0].reply(publicationPreview())
  const review = await prepared.result
  assert.equal(review.ok, true)
  await tick()
  // 预览成功也不产生任何写请求；只有用户再次明确确认才上榜。
  assert.equal(host.calls.length, 1)
})

test('预览返回可发布但还没有公开项时照常签发审阅：首次上榜不能因此被挡', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  // 真实 Hub 对从未公开过的合格成绩只给 eligible，publicItem 为空。
  host.calls[0].reply(publicationPreview({ state: 'notPublished', publicItem: null, eligible: true }))
  const review = await prepared.result
  assert.equal(review.ok, true)
  const task = flows.publish((review as { value: PublishReview }).value)
  assert.equal(host.calls[1].request.method, 'PUT')
  host.calls[1].reply(publicationReceipt('publish'))
  const applied = await task.result
  assert.equal(applied.ok && applied.value.state, 'published')
})

test('不可发布的预览不签发审阅对象：零写请求', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview({ eligible: false, publicItem: null }))
  const review = await prepared.result
  assert.equal(review.ok, false)
  assert.equal((review as { error: { code: string } }).error.code, 'INVALID')
  assert.equal(host.calls.length, 1)
})

test('没有签发过的审阅对象不能确认：零请求、零公开', async (t) => {
  const { host, flows } = rig(t)
  const fabricated = { kind: 'publish-review', resultId: RESULT_ID, expectedPublicationRevision: 'fixture-publication-rev-9', state: 'notPublished', expiresAtMs: COMPLETED_AT + 1000, reviewedAtMs: NOW } as unknown as PublishReview
  const result = await flows.publish(fabricated).result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'INVALID')
  assert.deepEqual(host.calls, [])
})

test('确认上榜：带 expectedPublicationRevision 与动作键，回执应用后清除待核', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = await prepared.result
  assert.equal(review.ok, true)
  const task = flows.publish((review as { value: PublishReview }).value)
  const [call] = host.calls.slice(1)
  assert.equal(call.request.method, 'PUT')
  assert.deepEqual(call.request.body, { expectedPublicationRevision: 'fixture-publication-rev-9' })
  assert.equal(call.request.headers?.['Idempotency-Key'], ACTION_KEY)
  call.reply(publicationReceipt('publish'))
  const applied = await task.result
  assert.equal(applied.ok, true)
  assert.equal(applied.ok && applied.value.state, 'published')
  assert.equal(flows.pendingReceipt(RESULT_ID), undefined)
})

test('同一审阅对象只能确认一次，重复确认不重复提交', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  const first = flows.publish(review.value)
  host.calls[1].reply(publicationReceipt('publish'))
  assert.equal((await first.result).ok, true)
  const second = await flows.publish(review.value).result
  assert.equal(second.ok, false)
  assert.equal((second as { error: { code: string } }).error.code, 'INVALID')
  assert.equal(host.calls.length, 2)
})

test('预览窗口过期后确认不通过，也不再发写请求', async (t) => {
  const { host, flows, setNow } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  setNow(COMPLETED_AT + 168 * 60 * 60 * 1000)
  const result = await flows.publish(review.value).result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'INVALID')
  assert.equal(host.calls.length, 1)
})

test('动作键缺失或不合格时不上榜、不发请求', async (t) => {
  const { host, flows, setKey } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  setKey('not-a-uuid')
  const result = await flows.publish(review.value).result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'UNAVAILABLE')
  assert.equal(host.calls.length, 1)
})

test('上榜结果未知时保留待核：unresolved 不推断未写，只在原键上查证', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  const task = flows.publish(review.value)
  host.calls[1].reply(errorBody('service_unavailable'), 503)
  const failed = await task.result
  assert.equal(failed.ok, false)
  assert.deepEqual(flows.pendingReceipt(RESULT_ID), { action: 'publish', key: ACTION_KEY })

  const unresolved = flows.checkReceipt(RESULT_ID)
  assert.match(host.calls[2].request.path, new RegExp(`/receipts/publish/${ACTION_KEY}$`))
  host.calls[2].reply({ action: 'publish', key: ACTION_KEY, outcome: 'unresolved' })
  const checked = await unresolved.result
  assert.equal(checked.ok && checked.value.outcome, 'unresolved')
  assert.deepEqual(flows.pendingReceipt(RESULT_ID), { action: 'publish', key: ACTION_KEY })

  const applied = flows.checkReceipt(RESULT_ID)
  host.calls[3].reply(publicationReceipt('publish'))
  const receipt = await applied.result
  assert.equal(receipt.ok && receipt.value.outcome, 'applied')
  assert.equal(flows.pendingReceipt(RESULT_ID), undefined)
})

test('撤回只对已公开版本签发；撤回带期望公开版本与动作键', async (t) => {
  const { host, flows, invalid } = rig(t)
  const blocked = flows.prepareWithdraw(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const rejected = await blocked.result
  assert.equal(rejected.ok, false)
  assert.equal((rejected as { error: { code: string } }).error.code, 'INVALID')
  assert.deepEqual(invalid.at(-1), { kind: 'withdraw-review', resultId: RESULT_ID, reason: 'preview-not-published' })
  assert.equal(host.calls.length, 1)

  const prepared = flows.prepareWithdraw(RESULT_ID)
  host.calls[1].reply(publicationPreview({ state: 'published', eligible: false, publicItem: null }))
  const review = (await prepared.result) as { ok: true, value: WithdrawReview }
  const task = flows.withdraw(review.value)
  const [call] = host.calls.slice(2)
  assert.equal(call.request.method, 'DELETE')
  assert.equal(call.request.headers?.['X-Expected-Publication-Revision'], 'fixture-publication-rev-9')
  assert.equal(call.request.headers?.['Idempotency-Key'], ACTION_KEY)
  call.reply(publicationReceipt('unpublish'))
  const applied = await task.result
  assert.equal(applied.ok && applied.value.state, 'withdrawn')
})

test('撤回失败保留公开状态并记录待核，不假装已撤回', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.prepareWithdraw(RESULT_ID)
  host.calls[0].reply(publicationPreview({ state: 'published', eligible: false, publicItem: null }))
  const review = (await prepared.result) as { ok: true, value: WithdrawReview }
  const task = flows.withdraw(review.value)
  host.calls[1].reply(errorBody('service_unavailable'), 503)
  const failed = await task.result
  assert.equal(failed.ok, false)
  assert.deepEqual(flows.pendingReceipt(RESULT_ID), { action: 'unpublish', key: ACTION_KEY })

  const reread = flows.read(RESULT_ID)
  host.calls[2].reply(privateResult({ publication: published() }))
  const current = await reread.result
  assert.equal(current.ok && current.value.publication.state, 'published')
})

test('远端删除先重读当前私存版本，版本冲突定义为终态并重新预览', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.prepareRemove(RESULT_ID)
  assert.equal(host.calls[0].request.method, 'GET')
  assert.match(host.calls[0].request.path, new RegExp(`/me/results/${RESULT_ID}$`))
  host.calls[0].reply(privateResult())
  const review = await prepared.result
  assert.equal(review.ok, true)
  const task = flows.remove((review as { ok: true, value: DeleteReview }).value)
  const [call] = host.calls.slice(1)
  assert.equal(call.request.method, 'DELETE')
  assert.equal(call.request.headers?.['X-Expected-Result-Revision'], privateResult().resultRevision)
  assert.equal(call.request.headers?.['Idempotency-Key'], ACTION_KEY)
  call.reply(errorBody('revision_conflict'), 409)
  const result = await task.result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'CONFLICT')
  assert.equal(flows.pendingReceipt(RESULT_ID), undefined)
})

test('远端删除成功后只返回原 resultId，本机记录与本机历史不连带变化', async (t) => {
  const { host, flows } = rig(t)
  const { history, disk } = localHistory()
  const prepared = flows.prepareRemove(RESULT_ID)
  host.calls[0].reply(privateResult())
  const review = (await prepared.result) as { ok: true, value: DeleteReview }
  const task = flows.remove(review.value)
  host.calls[1].reply(deleteReceipt())
  const result = await task.result
  assert.deepEqual(result, { ok: true, value: { resultId: RESULT_ID } })
  assert.equal(history.list().status, 'ready')
  const records = history.list()
  assert.equal(records.status === 'ready' && records.value.length, 1)
  assert.equal(Array.isArray(disk()) && (disk() as unknown[]).length, 1)
})

test('本机清除不发远端请求、不声称撤榜；远端删除不动本机记录', async (t) => {
  const { host, flows } = rig(t)
  const { history } = localHistory()
  assert.equal(await history.deleteRecord(localRecord().id, 'local'), 'deleted')
  assert.deepEqual(host.calls, [])
  assert.deepEqual(history.list(), { status: 'ready', value: [] })

  const prepared = flows.prepareRemove(RESULT_ID)
  host.calls[0].reply(privateResult())
  const review = (await prepared.result) as { ok: true, value: DeleteReview }
  const task = flows.remove(review.value)
  host.calls[1].reply(deleteReceipt())
  await task.result
  assert.deepEqual(history.list(), { status: 'ready', value: [] })
})

test('认领缺少双证：不预览、不发请求，也不自动重登', async (t) => {
  const { host, flows } = rig(t)
  const result = await flows.prepareClaim(RESULT_ID).result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'AUTH_REQUIRED')
  assert.deepEqual(host.calls, [])
})

test('认领是两段独立确认：claim-previews 之后才提交 claim', async (t) => {
  const { host, flows } = rig(t, { claim: true })
  const prepared = flows.prepareClaim(RESULT_ID)
  assert.equal(host.calls[0].request.method, 'POST')
  assert.equal(host.calls.length, 1)
  host.calls[0].reply(claimPreview(), 201)
  const review = await prepared.result
  assert.equal(review.ok, true)
  assert.equal(host.calls.length, 1)
  const task = flows.claim((review as { ok: true, value: ClaimReview }).value)
  assert.equal(host.calls[1].request.method, 'PUT')
  assert.deepEqual(host.calls[1].request.body, { claimToken: 'fixture-claim-token-1' })
  assert.equal(host.calls[1].request.headers?.['Idempotency-Key'], ACTION_KEY)
  host.calls[1].reply(claimReceipt())
  const applied = await task.result
  assert.equal(applied.ok && applied.value.resultRevision, 'fixture-result-rev-claimed')
})

test('认领失败保留原状态与待核，不替换账号或重放', async (t) => {
  const { host, flows } = rig(t, { claim: true })
  const prepared = flows.prepareClaim(RESULT_ID)
  host.calls[0].reply(claimPreview(), 201)
  const review = (await prepared.result) as { ok: true, value: ClaimReview }
  const task = flows.claim(review.value)
  host.calls[1].reply(errorBody('claim_conflict'), 409)
  const result = await task.result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'CONFLICT')
  assert.equal(flows.pendingReceipt(RESULT_ID), undefined)
  assert.equal(host.calls.length, 2)
})

test('换号后原审阅对象不能落到新账号：零新请求，报告会话已切换', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  host.change({ newCredential: true })
  const result = await flows.publish(review.value).result
  assert.equal(result.ok, false)
  assert.equal((result as { error: { code: string } }).error.code, 'SESSION_CHANGED')
  assert.equal(host.calls.length, 1)
})

test('换号或退出清掉待核回执，迟到成功回执不改判为已上榜', async (t) => {
  const { host, flows } = rig(t)
  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  const task = flows.publish(review.value)
  host.calls[1].reply(errorBody('service_unavailable'), 503)
  await task.result
  assert.ok(flows.pendingReceipt(RESULT_ID))

  const inFlight = flows.preparePublish(RESULT_ID)
  host.calls[2].reply(publicationPreview())
  host.change({ newCredential: true })
  await inFlight.result
  assert.equal(flows.pendingReceipt(RESULT_ID), undefined)
  const checked = await flows.checkReceipt(RESULT_ID).result
  assert.equal(checked.ok, false)
})

test('页面操作矩阵按状态、待核与截止决定，不把本机记录当本人状态', () => {
  const base = {
    resultId: RESULT_ID,
    resultRevision: 'rev-1',
    summary: privateResult().summary,
    completedAtMs: COMPLETED_AT,
    retainedUntilMs: COMPLETED_AT + 1209600000,
    expiresAtMs: COMPLETED_AT + 168 * 60 * 60 * 1000,
    asOfMs: NOW,
    claimable: false,
  }
  const unpublished = publicationActions({ ...base, publication: { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null } }, { pending: false, now: NOW })
  assert.deepEqual(unpublished, { publish: true, withdraw: false, claim: false, remove: true, receipt: false })

  const publishedView = publicationActions({ ...base, publication: published() }, { pending: false, now: NOW })
  assert.equal(publishedView.withdraw, true)
  assert.equal(publishedView.publish, false)

  const pendingView = publicationActions({ ...base, publication: { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null } }, { pending: true, now: NOW })
  assert.deepEqual(pendingView, { publish: false, withdraw: false, claim: false, remove: false, receipt: true })

  const expired = publicationActions({ ...base, publication: { ...withdrawnPublication(), state: 'expired', expiresAtMs: COMPLETED_AT + 168 * 60 * 60 * 1000 } }, { pending: false, now: COMPLETED_AT + 169 * 60 * 60 * 1000 })
  assert.equal(expired.publish, false)
  assert.equal(expired.remove, true)

  const claimable = publicationActions({ ...base, claimable: true, publication: { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null } }, { pending: false, now: NOW })
  assert.equal(claimable.claim, true)
})

test('列表与详情读取使用同一作用域，换号后旧游标不再续读', async (t) => {
  const { host, flows } = rig(t)
  const listed = hubHistoryResults.list()
  host.calls[0].reply(resultsPage([privateResult()], 'cursor-a'))
  const page = await listed.result
  assert.equal(page.ok && page.value.nextCursor, 'cursor-a')
  assert.equal(page.ok && page.value.items.length, 1)
  host.change({ newCredential: true, subjectId: 'aabbccdd-1234-4321-a123-00000000000b' })
  const next = hubHistoryResults.list({ cursor: 'cursor-a' })
  assert.equal(host.calls[1].scope.subjectId, 'aabbccdd-1234-4321-a123-00000000000b')
  host.calls[1].reply(errorBody('invalid_input'), 422)
  const failed = await next.result
  assert.equal(failed.ok, false)
  assert.equal((failed as { error: { code: string } }).error.code, 'INVALID')
  const read = flows.read(RESULT_ID)
  assert.equal(typeof read.cancel, 'function')
  read.cancel()
})

test('预览被拒的 INVALID 诊断能指出命中哪个条件', async (t) => {
  const { host, flows, invalid } = rig(t)

  const ineligible = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview({ eligible: false, publicItem: null }))
  assert.equal((await ineligible.result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'preview-not-eligible' })

  const alreadyPublished = flows.preparePublish(RESULT_ID)
  host.calls[1].reply(publicationPreview({ state: 'published', publicItem: null }))
  assert.equal((await alreadyPublished.result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'preview-already-published' })

  const expiredPreview = flows.preparePublish(RESULT_ID)
  host.calls[2].reply(publicationPreview({ expiresAtMs: NOW - 1 }))
  assert.equal((await expiredPreview.result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'preview-expired' })

  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[3].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  const submitted = flows.publish(review.value)
  host.calls[4].reply(errorBody('service_unavailable'), 503)
  await submitted.result
  assert.deepEqual(flows.pendingReceipt(RESULT_ID), { action: 'publish', key: ACTION_KEY })

  const blocked = flows.preparePublish(RESULT_ID)
  host.calls[5].reply(publicationPreview())
  assert.equal((await blocked.result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'pending-receipt' })
})

test('确认被拒的 INVALID 诊断区分未签发、已用过、类型不符与过期', async (t) => {
  const { host, flows, invalid, setNow } = rig(t)

  const fabricated = {
    kind: 'publish-review',
    resultId: RESULT_ID,
    expectedPublicationRevision: 'fixture-publication-rev-9',
    state: 'notPublished',
    expiresAtMs: NOW + 1000,
    reviewedAtMs: NOW,
  } as unknown as PublishReview
  assert.equal((await flows.publish(fabricated).result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'review-not-issued' })

  const prepared = flows.preparePublish(RESULT_ID)
  host.calls[0].reply(publicationPreview())
  const review = (await prepared.result) as { ok: true, value: PublishReview }
  const first = flows.publish(review.value)
  host.calls[1].reply(publicationReceipt('publish'))
  await first.result
  const second = await flows.publish(review.value).result
  assert.equal((second as { error: { code: string } }).error.code, 'INVALID')
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'review-spent' })

  const withdrawPrepared = flows.prepareWithdraw(RESULT_ID)
  host.calls[2].reply(publicationPreview({ state: 'published', publicItem: null }))
  const withdrawReview = (await withdrawPrepared.result) as { ok: true, value: WithdrawReview }
  assert.equal((await flows.publish(withdrawReview.value as unknown as PublishReview).result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'review-kind-mismatch' })
  assert.equal(host.calls.length, 3, '类型不符不发写请求')

  const expiringPrepared = flows.preparePublish(RESULT_ID)
  host.calls[3].reply(publicationPreview())
  const expiring = (await expiringPrepared.result) as { ok: true, value: PublishReview }
  setNow(NOW + 169 * 60 * 60 * 1000)
  assert.equal((await flows.publish(expiring.value).result).ok, false)
  assert.deepEqual(invalid.at(-1), { kind: 'publish-review', resultId: RESULT_ID, reason: 'review-expired' })
  assert.equal(host.calls.length, 4, '过期后不发写请求')
})

test('没有待查动作时查证记录 receipt-not-pending，不发请求', async (t) => {
  const { host, flows, invalid } = rig(t)
  const result = await flows.checkReceipt(RESULT_ID).result
  assert.equal((result as { error: { code: string } }).error.code, 'INVALID')
  assert.deepEqual(invalid, [{ kind: 'receipt', resultId: RESULT_ID, reason: 'receipt-not-pending' }])
  assert.deepEqual(host.calls, [])
})
