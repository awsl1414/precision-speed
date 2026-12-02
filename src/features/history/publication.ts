import type { OwnResultsScope, OwnResultsTask } from './hub-results-client.ts'
import type {
  OwnClaimApplied,
  OwnClaimPreview,
  OwnPrivateResult,
  OwnPublicationChange,
  OwnPublicationPreview,
  OwnPublicItem,
  OwnReceiptAction,
  OwnResultReceipt,
  OwnResultsFailure,
  OwnResultsResult,
  OwnResultSummary,
} from './hub-results-contract.ts'
import type { HubHistoryResults } from './hub-results-runtime.ts'
import { sameOwnResultsScope } from './hub-results-client.ts'
import { failure, ok, PUBLICATION_WINDOW_MS } from './hub-results-contract.ts'

export interface HistoryOwnResultView {
  readonly resultId: string
  readonly resultRevision: string
  readonly summary: OwnResultSummary
  readonly completedAtMs: number
  readonly retainedUntilMs: number
  readonly publication: OwnPrivateResult['publication']
  readonly expiresAtMs: number
  readonly claimable: boolean
  readonly asOfMs: number
}

// 预览与确认是两种独立事实。确认函数只接受本模块签发、尚未使用且仍在窗口内的原审阅对象，
// 页面不得自行构造这些对象，也不能把一次预览复用到另一个版本上。
export interface PublishReview {
  readonly kind: 'publish-review'
  readonly reviewId: string
  readonly resultId: string
  readonly expectedPublicationRevision: string
  readonly state: 'notPublished' | 'withdrawn'
  readonly publicItem: OwnPublicItem
  readonly expiresAtMs: number
  readonly reviewedAtMs: number
}

export interface WithdrawReview {
  readonly kind: 'withdraw-review'
  readonly reviewId: string
  readonly resultId: string
  readonly expectedPublicationRevision: string
  readonly expiresAtMs: number
  readonly reviewedAtMs: number
}

export interface DeleteReview {
  readonly kind: 'delete-review'
  readonly reviewId: string
  readonly resultId: string
  readonly expectedResultRevision: string
  readonly retainedUntilMs: number
  readonly reviewedAtMs: number
}

export interface ClaimReview {
  readonly kind: 'claim-review'
  readonly reviewId: string
  readonly resultId: string
  readonly resultRevision: string
  readonly claimToken: string
  readonly summary: OwnResultSummary
  readonly expiresAtMs: number
  readonly retainedUntilMs: number
  readonly reviewedAtMs: number
}

export type PublicationReview = PublishReview | WithdrawReview | DeleteReview | ClaimReview

export interface PendingReceipt {
  readonly action: OwnReceiptAction
  readonly key: string
}

const finalCodes = new Set(['INVALID', 'CONFLICT', 'NOT_FOUND', 'LEADERBOARD_DISABLED', 'AUTH_REQUIRED'])

function delivered<T>(value: OwnResultsResult<T>): OwnResultsTask<T> {
  return { result: Promise.resolve(value), cancel: () => {} }
}

function publicationExpiry(completedAtMs: number): number {
  return completedAtMs + PUBLICATION_WINDOW_MS
}

export function createHistoryPublicationFlows(deps: {
  readonly results: HubHistoryResults
  readonly now?: () => number
}) {
  const now = deps.now ?? (() => Date.now())
  // 页面可能把审阅对象放进反应式引用，读回时拿到的是代理而不是原对象。
  // 因此按模块签发的不透明 reviewId 记账，身份判断不依赖对象引用。
  const issued = new Map<string, { readonly kind: PublicationReview['kind'], readonly scope: OwnResultsScope }>()
  const spent = new Set<string>()
  let reviewSequence = 0
  const pending = new Map<string, PendingReceipt>()

  // 退出、换号、换部署或凭证更替后，旧确认与原键查证都不再属于当前作用域。
  deps.results.onChange(() => pending.clear())

  // 审阅对象绑定签发时的原作用域；换号、退出或换部署后原确认不能再落到新账号上。
  function issue<T extends PublicationReview>(review: Omit<T, 'reviewId'>): T {
    const scope = deps.results.scope()
    const reviewId = `review-${++reviewSequence}`
    if (!scope) {
      return { ...review, reviewId } as T
    }
    issued.set(reviewId, { kind: review.kind as PublicationReview['kind'], scope })
    return { ...review, reviewId } as T
  }

  function consume(review: PublicationReview, kind: PublicationReview['kind'], deadlineMs: number): OwnResultsFailure | undefined {
    const entry = typeof review.reviewId === 'string' ? issued.get(review.reviewId) : undefined
    if (!entry || spent.has(review.reviewId) || entry.kind !== kind || review.kind !== kind) {
      return { code: 'INVALID', retryable: false }
    }
    spent.add(review.reviewId)
    const scope = deps.results.scope()
    if (!scope || !sameOwnResultsScope(scope, entry.scope)) {
      return { code: 'SESSION_CHANGED', retryable: false }
    }
    if (!(now() < deadlineMs)) {
      return { code: 'INVALID', retryable: false }
    }
    return undefined
  }

  function settle<T>(resultId: string, result: OwnResultsResult<T>): OwnResultsResult<T> {
    if (result.ok) {
      pending.delete(resultId)
      return result
    }
    if (finalCodes.has(result.error.code) || result.error.code === 'SESSION_CHANGED') {
      pending.delete(resultId)
      return result
    }
    return result
  }

  function view(record: OwnPrivateResult, claimable: boolean, asOfMs: number): HistoryOwnResultView {
    return {
      resultId: record.resultId,
      resultRevision: record.resultRevision,
      summary: record.summary,
      completedAtMs: record.summary.completedAtMs,
      retainedUntilMs: record.retainedUntilMs,
      publication: record.publication,
      expiresAtMs: publicationExpiry(record.summary.completedAtMs),
      claimable,
      asOfMs,
    }
  }

  return {
    read(resultId: string): OwnResultsTask<HistoryOwnResultView> {
      const task = deps.results.get(resultId)
      const claimable = deps.results.scope()?.claim === true
      return {
        cancel: task.cancel,
        result: task.result.then(result => result.ok
          ? ok(view(result.value, claimable, now()))
          : result),
      }
    },

    preparePublish(resultId: string): OwnResultsTask<PublishReview> {
      const task = deps.results.publicationPreview(resultId)
      return {
        cancel: task.cancel,
        result: task.result.then((result): OwnResultsResult<PublishReview> => {
          if (!result.ok) {
            return result
          }
          const preview: OwnPublicationPreview = result.value
          if (!preview.eligible || !preview.publicItem || preview.state === 'published'
            || !(now() < preview.expiresAtMs) || pending.has(resultId)) {
            return failure('INVALID')
          }
          return ok(issue({
            kind: 'publish-review' as const,
            resultId,
            expectedPublicationRevision: preview.publicationRevision,
            state: preview.state === 'withdrawn' ? 'withdrawn' as const : 'notPublished' as const,
            publicItem: preview.publicItem,
            expiresAtMs: preview.expiresAtMs,
            reviewedAtMs: now(),
          }))
        }),
      }
    },

    publish(review: PublishReview): OwnResultsTask<OwnPublicationChange> {
      const rejected = consume(review, 'publish-review', review.expiresAtMs)
      if (rejected) {
        return delivered({ ok: false, error: rejected })
      }
      const actionKey = deps.results.createActionKey()
      if (!actionKey) {
        return delivered(failure('UNAVAILABLE'))
      }
      pending.set(review.resultId, { action: 'publish', key: actionKey })
      const task = deps.results.publish(review.resultId, {
        publicationRevision: review.expectedPublicationRevision,
        actionKey,
      })
      return {
        cancel: task.cancel,
        result: task.result.then(result => settle(review.resultId, result)),
      }
    },

    prepareWithdraw(resultId: string): OwnResultsTask<WithdrawReview> {
      const task = deps.results.publicationPreview(resultId)
      return {
        cancel: task.cancel,
        result: task.result.then((result): OwnResultsResult<WithdrawReview> => {
          if (!result.ok) {
            return result
          }
          const preview = result.value
          if (preview.state !== 'published' || pending.has(resultId)) {
            return failure('INVALID')
          }
          return ok(issue({
            kind: 'withdraw-review' as const,
            resultId,
            expectedPublicationRevision: preview.publicationRevision,
            expiresAtMs: preview.expiresAtMs,
            reviewedAtMs: now(),
          }))
        }),
      }
    },

    withdraw(review: WithdrawReview): OwnResultsTask<OwnPublicationChange> {
      const rejected = consume(review, 'withdraw-review', review.expiresAtMs)
      if (rejected) {
        return delivered({ ok: false, error: rejected })
      }
      const actionKey = deps.results.createActionKey()
      if (!actionKey) {
        return delivered(failure('UNAVAILABLE'))
      }
      pending.set(review.resultId, { action: 'unpublish', key: actionKey })
      const task = deps.results.withdraw(review.resultId, {
        publicationRevision: review.expectedPublicationRevision,
        actionKey,
      })
      return {
        cancel: task.cancel,
        result: task.result.then(result => settle(review.resultId, result)),
      }
    },

    // 远端删除单独预览：重新读取当前私存版本，用户确认后才带 X-Expected-Revision 与动作键提交。
    prepareRemove(resultId: string): OwnResultsTask<DeleteReview> {
      const task = deps.results.get(resultId)
      return {
        cancel: task.cancel,
        result: task.result.then((result): OwnResultsResult<DeleteReview> => {
          if (!result.ok) {
            return result
          }
          if (pending.has(resultId)) {
            return failure('INVALID')
          }
          return ok(issue({
            kind: 'delete-review' as const,
            resultId,
            expectedResultRevision: result.value.resultRevision,
            retainedUntilMs: result.value.retainedUntilMs,
            reviewedAtMs: now(),
          }))
        }),
      }
    },

    remove(review: DeleteReview): OwnResultsTask<{ readonly resultId: string }> {
      const rejected = consume(review, 'delete-review', review.retainedUntilMs)
      if (rejected) {
        return delivered({ ok: false, error: rejected })
      }
      const actionKey = deps.results.createActionKey()
      if (!actionKey) {
        return delivered(failure('UNAVAILABLE'))
      }
      pending.set(review.resultId, { action: 'delete', key: actionKey })
      const task = deps.results.remove(review.resultId, { resultRevision: review.expectedResultRevision, actionKey })
      return {
        cancel: task.cancel,
        result: task.result.then(result => settle(review.resultId, result)),
      }
    },

    // 认领只在当前账号与原游客双证成立时可用；预览只取一条，不批量、不重传、不自动上榜。
    prepareClaim(resultId: string): OwnResultsTask<ClaimReview> {
      if (deps.results.scope()?.claim !== true) {
        return delivered(failure('AUTH_REQUIRED'))
      }
      const task = deps.results.claimPreviews(resultId)
      return {
        cancel: task.cancel,
        result: task.result.then((result): OwnResultsResult<ClaimReview> => {
          if (!result.ok) {
            return result
          }
          const preview: OwnClaimPreview = result.value
          if (pending.has(resultId)) {
            return failure('INVALID')
          }
          return ok(issue({
            kind: 'claim-review' as const,
            resultId,
            resultRevision: preview.resultRevision,
            claimToken: preview.claimToken,
            summary: preview.summary,
            expiresAtMs: preview.expiresAtMs,
            retainedUntilMs: preview.retainedUntilMs,
            reviewedAtMs: now(),
          }))
        }),
      }
    },

    claim(review: ClaimReview): OwnResultsTask<OwnClaimApplied> {
      const rejected = consume(review, 'claim-review', review.expiresAtMs)
      if (rejected) {
        return delivered({ ok: false, error: rejected })
      }
      const actionKey = deps.results.createActionKey()
      if (!actionKey) {
        return delivered(failure('UNAVAILABLE'))
      }
      pending.set(review.resultId, { action: 'claim', key: actionKey })
      const task = deps.results.claim(review.resultId, { claimToken: review.claimToken, actionKey })
      return {
        cancel: task.cancel,
        result: task.result.then(result => settle(review.resultId, result)),
      }
    },

    // 结果未知时只按原动作、原键查证；`unresolved` 与普通 404 都不推断未写。
    pendingReceipt(resultId: string): PendingReceipt | undefined {
      const entry = pending.get(resultId)
      return entry && { ...entry }
    },

    checkReceipt(resultId: string): OwnResultsTask<OwnResultReceipt> {
      const entry = pending.get(resultId)
      if (!entry) {
        return delivered(failure('INVALID'))
      }
      const task = deps.results.receipt(entry.action, entry.key)
      return {
        cancel: task.cancel,
        result: task.result.then((result) => {
          if (result.ok && result.value.outcome === 'applied') {
            pending.delete(resultId)
          }
          return result
        }),
      }
    },

    clearPending(resultId?: string): void {
      if (resultId === undefined) {
        pending.clear()
        return
      }
      pending.delete(resultId)
    },
  }
}

export type HistoryPublicationFlows = ReturnType<typeof createHistoryPublicationFlows>

export interface HistoryPublicationActions {
  readonly publish: boolean
  readonly withdraw: boolean
  readonly claim: boolean
  readonly remove: boolean
  readonly receipt: boolean
}

// 页面只依据这里的判断显示操作；未预览、未知结果和过期都保持原状态。
export function publicationActions(view: HistoryOwnResultView, options: { readonly pending: boolean, readonly now: number }): HistoryPublicationActions {
  const within = options.now < view.expiresAtMs
  const withdraw = view.publication.state === 'published'
  const publish = !withdraw && within && (view.publication.state === 'notPublished' || view.publication.state === 'withdrawn')
  return {
    publish: publish && !options.pending,
    withdraw: withdraw && !options.pending,
    claim: view.claimable && !options.pending && within,
    remove: !options.pending,
    receipt: options.pending,
  }
}

export function publicationChangeView(change: OwnPublicationChange): { readonly expiresAtMs: number, readonly state: OwnPublicationChange['state'] } {
  return { expiresAtMs: change.expiresAtMs, state: change.state }
}
