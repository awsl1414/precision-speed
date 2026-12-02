/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器。 */
import type { OwnPrivateResult, OwnResultsPage, OwnResultsResult } from '../../src/features/history/hub-results-contract.ts'
import type { PendingReceipt, WithdrawReview } from '../../src/features/history/publication.ts'
import type { HubTask } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { failure, ok } from '../../src/features/history/hub-results-contract.ts'
import { createRankingWithdrawals } from '../../src/features/ranking/own-withdrawals.ts'
import { withdrawalCopy, withdrawalNotices } from '../../src/features/ranking/state-copy.ts'

const COMPLETED_AT = 1796083199000
const PUBLICATION_ID = 'e0000000-0000-4000-8000-000000000001'
const OTHER_PUBLICATION_ID = 'e0000000-0000-4000-8000-000000000002'
const RESULT_ID = 'd0000000-0000-4000-8000-000000000003'
const OTHER_RESULT_ID = 'd0000000-0000-4000-8000-000000000004'
const REVISION = 'fixture-publication-rev-9'
const tick = () => setImmediate()

function published(resultId: string, publicationId: string): OwnPrivateResult {
  return {
    resultId,
    roundId: 'd0000000-0000-4000-8000-000000000001',
    revision: 'fixture-result-rev-3',
    summary: { nodeId: 'fixture-site-a', methodId: 'fixture-method-a', completedAtMs: COMPLETED_AT, downloadBps: 10_000_000, uploadBps: 4_000_000, latencyMs: 28 },
    savedAtMs: COMPLETED_AT + 500,
    retainedUntilMs: COMPLETED_AT + 1_209_600_000,
    publication: { state: 'published', publicationId, publicationRevision: REVISION, expiresAtMs: COMPLETED_AT + 604_800_000 },
    comparisonKey: 'fixture-comparison-key',
  }
}

function page(items: OwnPrivateResult[]): OwnResultsPage {
  return { items, nextCursor: null, asOfMs: COMPLETED_AT + 1000 }
}

function delivered<T>(value: OwnResultsResult<T>): HubTask<OwnResultsResult<T>> {
  return { result: Promise.resolve(value), cancel: () => {} }
}

interface Fixture {
  readonly available?: boolean
  readonly items?: OwnPrivateResult[]
  readonly withdrawResults?: OwnResultsResult<{ readonly resultId: string, readonly publicationRevision: string, readonly state: 'withdrawn', readonly expiresAtMs: number }>[]
  readonly receiptOutcomes?: ('applied' | 'unresolved')[]
  readonly pending?: boolean
}

function fixture(options: Fixture = {}) {
  const log = { prepared: [] as string[], withdrawn: [] as WithdrawReview[], checks: [] as string[], lists: 0 }
  const withdrawQueue = [...(options.withdrawResults ?? [ok({ resultId: RESULT_ID, publicationRevision: 'fixture-publication-rev-10', state: 'withdrawn' as const, expiresAtMs: COMPLETED_AT + 604_800_000 })])]
  const receiptQueue = [...(options.receiptOutcomes ?? [])]
  let currentItems = options.items ?? [published(RESULT_ID, PUBLICATION_ID)]
  let pendingReceipt: PendingReceipt | undefined = options.pending
    ? { action: 'unpublish', key: 'fixture-action-key' }
    : undefined
  const withdrawals = createRankingWithdrawals({
    results: {
      available: () => options.available ?? true,
      list: () => {
        log.lists++
        return delivered(ok(page(currentItems)))
      },
      onChange: () => () => {},
    },
    flows: {
      prepareWithdraw(resultId: string) {
        log.prepared.push(resultId)
        const review: WithdrawReview = {
          kind: 'withdraw-review',
          reviewId: `review-${log.prepared.length}`,
          resultId,
          expectedPublicationRevision: REVISION,
          expiresAtMs: COMPLETED_AT + 604_800_000,
          reviewedAtMs: COMPLETED_AT + 1000,
        }
        return delivered(ok(review))
      },
      withdraw(review: WithdrawReview) {
        log.withdrawn.push(review)
        const next = withdrawQueue.shift()
        if (!next) {
          throw new Error('unexpected withdraw')
        }
        if (!next.ok && options.pending) {
          pendingReceipt = { action: 'unpublish', key: 'fixture-action-key' }
        }
        if (next.ok) {
          // 撤回生效后 Hub 私存投影不再给出公开标识。
          currentItems = currentItems.map(item => item.resultId === review.resultId
            ? { ...item, publication: { state: 'withdrawn' as const, publicationId: null, publicationRevision: null, expiresAtMs: null } }
            : item)
        }
        return delivered(next)
      },
      pendingReceipt: () => pendingReceipt,
      checkReceipt: (resultId: string) => {
        log.checks.push(resultId)
        const outcome = receiptQueue.shift() ?? 'unresolved'
        if (outcome === 'applied') {
          pendingReceipt = undefined
          // 核对生效即等于原撤回已写入：Hub 私存投影不再给出公开标识。
          currentItems = currentItems.map(item => item.resultId === resultId
            ? { ...item, publication: { state: 'withdrawn' as const, publicationId: null, publicationRevision: null, expiresAtMs: null } }
            : item)
        }
        return delivered(ok({ action: 'unpublish', key: 'fixture-action-key', outcome, ...(outcome === 'applied' ? { appliedAtMs: COMPLETED_AT + 2000, result: {} } : {}) } as never))
      },
    },
  })
  return { withdrawals, log }
}

const preview = { nodeLabel: '上海 · 沪上节点', completedAtMs: COMPLETED_AT, downloadBps: 10_000_000, uploadBps: 4_000_000, latencyMs: 28 }

test('本人行只由 Hub 公开标识匹配：未公开、已撤回或缺标识的记录都不算本人', async () => {
  const { withdrawals } = fixture({
    items: [
      published(RESULT_ID, PUBLICATION_ID),
      { ...published(OTHER_RESULT_ID, OTHER_PUBLICATION_ID), publication: { state: 'withdrawn', publicationId: null, publicationRevision: null, expiresAtMs: null } },
      { ...published(RESULT_ID, PUBLICATION_ID), resultId: 'd0000000-0000-4000-8000-000000000005', publication: { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null } },
    ],
  })
  await withdrawals.refresh()
  assert.deepEqual(withdrawals.getSnapshot().rows, [{ publicationId: PUBLICATION_ID, resultId: RESULT_ID }])
  assert.equal(withdrawals.ownResultFor(PUBLICATION_ID), RESULT_ID)
  assert.equal(withdrawals.ownResultFor(OTHER_PUBLICATION_ID), undefined)
})

test('未登录或未装配时不给本人行，也不发请求', async () => {
  const { withdrawals, log } = fixture({ available: false })
  await withdrawals.refresh()
  assert.equal(withdrawals.getSnapshot().status, 'unavailable')
  assert.deepEqual(withdrawals.getSnapshot().rows, [])
  assert.equal(log.lists, 0)
})

test('撤回成功：按预览签发的期望版本提交，成功后隐藏该行并重读本人记录', async () => {
  const { withdrawals, log } = fixture()
  await withdrawals.refresh()
  withdrawals.open(PUBLICATION_ID, preview)
  assert.equal(withdrawals.getSnapshot().stage, 'busy')
  await tick()
  assert.equal(withdrawals.getSnapshot().stage, 'confirm')
  assert.equal(withdrawalCopy.confirm.title, '撤回公开成绩')
  assert.equal(withdrawalCopy.confirm.confirm, '确认撤回')

  await withdrawals.confirm()
  assert.equal(log.prepared.length, 1)
  assert.equal(log.withdrawn.length, 1)
  assert.equal(log.withdrawn[0]!.expectedPublicationRevision, REVISION)
  const snapshot = withdrawals.getSnapshot()
  assert.equal(snapshot.stage, 'idle')
  assert.deepEqual(snapshot.withdrawn, [PUBLICATION_ID])
  assert.deepEqual(snapshot.rows, [])
  assert.equal(log.lists, 2)
})

test('撤回失败：保留公开行并给出「撤回失败，该成绩仍在公开列表」提示，不隐藏该行', async () => {
  const { withdrawals } = fixture({
    withdrawResults: [failure('UNAVAILABLE')],
  })
  await withdrawals.refresh()
  withdrawals.open(PUBLICATION_ID, preview)
  await tick()
  await withdrawals.confirm()
  const snapshot = withdrawals.getSnapshot()
  assert.equal(snapshot.stage, 'idle')
  assert.equal(snapshot.notice, withdrawalNotices.failed)
  assert.deepEqual(snapshot.withdrawn, [])
  assert.equal(snapshot.rows.length, 1)
})

test('撤回结果待核对：不把未决当成已撤回，重试核对生效后才移除行', async () => {
  const { withdrawals, log } = fixture({
    withdrawResults: [failure('UNAVAILABLE')],
    receiptOutcomes: ['unresolved', 'applied'],
    pending: true,
  })
  await withdrawals.refresh()
  withdrawals.open(PUBLICATION_ID, preview)
  await tick()
  await withdrawals.confirm()
  assert.equal(withdrawals.getSnapshot().stage, 'unresolved')
  assert.equal(withdrawalCopy.unresolved.title, '撤回结果待核对')
  assert.equal(withdrawalCopy.unresolved.description, '已保留当前记录。重试时会先核对公开状态。')
  assert.equal(withdrawalCopy.unresolved.confirm, '重试核对')
  assert.deepEqual(withdrawals.getSnapshot().withdrawn, [])

  await withdrawals.retryCheck()
  assert.equal(withdrawals.getSnapshot().stage, 'unresolved')
  assert.match(withdrawals.getSnapshot().notice, /未决不代表没有提交/)
  assert.deepEqual(withdrawals.getSnapshot().withdrawn, [])

  await withdrawals.retryCheck()
  assert.equal(withdrawals.getSnapshot().stage, 'idle')
  assert.deepEqual(withdrawals.getSnapshot().withdrawn, [PUBLICATION_ID])
  assert.deepEqual(withdrawals.getSnapshot().rows, [])
  assert.deepEqual(log.checks, [RESULT_ID, RESULT_ID])
})

test('公开记录已更新：版本冲突转「公开记录已更新 / 刷新记录」，不重试旧版本', async () => {
  const { withdrawals, log } = fixture({
    withdrawResults: [failure('CONFLICT')],
  })
  await withdrawals.refresh()
  withdrawals.open(PUBLICATION_ID, preview)
  await tick()
  await withdrawals.confirm()
  assert.equal(withdrawals.getSnapshot().stage, 'changed')
  assert.equal(withdrawalCopy.changed.title, '公开记录已更新')
  assert.equal(withdrawalCopy.changed.description, '请刷新确认最新记录，再决定是否撤回。')
  assert.equal(withdrawalCopy.changed.confirm, '刷新记录')
  withdrawals.dismissChanged()
  assert.equal(withdrawals.getSnapshot().stage, 'idle')
  assert.equal(log.withdrawn.length, 1)
})
