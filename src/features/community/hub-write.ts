import type { CloudErrorCode, CloudFailureV1, CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { IdentityAction } from '../identity/contracts.ts'
import type { HubCommunityIdentity } from '../identity/hub-identity.ts'
import type { HubCommunityClient } from './hub-r7-client.ts'
import type { Issue } from './hub-r7-contract.ts'
import type { ConfirmedAction } from './hub-r7-ledger.ts'
import type { CommunityFailure } from './hub-r7-response.ts'
import type { CommunityConfirmationFactory, CommunityWriteOperation, ConfirmationState, Outcome, WriteCommand, WritePreparation } from './write.ts'
import { describeWriteError } from './write.ts'

/**
 * 把页面现有的云写入命令翻译成 R7 的“准备—确认”流程。
 *
 * 迁移页面继续用 `communityCommand(op, input)` 组装意图，确认时由这里选取动作键、
 * 生成 R7 spec 并交给 `client.confirm`。页面不感知动作键、版本和回执形状，
 * 也不会绕过 R7 的一次性确认语义。
 *
 * 只覆盖 R7 首发 12 个 method/path 中的写操作。带图、话题或测速记录不在 R7 内，
 * 这里显式拒绝而不是剥离富字段后继续提交；富内容接入要等对应页面迁移。
 */

interface SubmitInput {
  readonly draftId?: string
  readonly category?: 'networkExperience' | 'broadbandPlan'
  readonly title?: string
  readonly body?: string
  readonly imageIds?: readonly string[]
  readonly topics?: readonly unknown[]
  readonly scoreReport?: unknown
  readonly postId?: string
  readonly expectedRevision?: number
  readonly retryUnchanged?: boolean
  readonly reuseConfirmedAttachment?: boolean
}

interface ReplyInput { readonly postId: string, readonly body: string }
interface DeletePostInput { readonly postId: string, readonly expectedRevision: number, readonly unpublishedOnly?: true }
interface DeleteReplyInput { readonly replyId: string }

const actions: Record<CommunityWriteOperation, IdentityAction> = {
  'community.submitPost': 'publish-post',
  'community.createReply': 'reply',
  'community.deletePost': 'delete-community-content',
  'community.deleteReply': 'delete-community-content',
}

const codes: Record<CommunityFailure['code'], CloudErrorCode> = {
  UNAVAILABLE: 'UNAVAILABLE',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  SESSION_CHANGED: 'AUTH_REQUIRED',
  CANCELLED: 'UNAVAILABLE',
  PROTOCOL: 'UNAVAILABLE',
  BAD_REQUEST: 'BAD_REQUEST',
  CURSOR_INVALID: 'CURSOR_INVALID',
  CONFLICT: 'CONFLICT',
  REQUEST_EXPIRED: 'REQUEST_EXPIRED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  REVIEW_UNAVAILABLE: 'REVIEW_UNAVAILABLE',
  RATE_LIMITED: 'RATE_LIMITED',
}

function cloudIssue(issue: Issue): CloudIssueV1 {
  return { field: issue.field, reason: issue.reason, ...(issue.index === undefined ? {} : { index: issue.index }) }
}

function cloudError(failure: CommunityFailure): CloudFailureV1['error'] {
  return {
    code: codes[failure.code],
    retryable: failure.retryable,
    ...(failure.issues?.length ? { issues: failure.issues.map(cloudIssue) } : {}),
  }
}

function richContent(input: SubmitInput): string | undefined {
  if (input.imageIds?.length) {
    return '当前服务暂未开放带图发布。请移除图片后再试。'
  }
  if (input.topics?.length) {
    return '当前服务暂未开放话题发布。请移除话题后再试。'
  }
  if (input.scoreReport || input.reuseConfirmedAttachment) {
    return '当前服务暂未开放附加测速记录。请移除测速记录后再试。'
  }
}

export interface HubCommunityWriterRuntime {
  readonly identity: HubCommunityIdentity
  readonly client: HubCommunityClient
  readonly createActionKey: () => string | undefined
}

interface Prepared {
  readonly ok: boolean
  readonly value?: ConfirmedAction<unknown>
  readonly error?: CommunityFailure
}

function prepare(
  client: HubCommunityClient,
  op: CommunityWriteOperation,
  input: unknown,
  action: { key: string, startedAtMs: number },
): Prepared {
  if (op === 'community.createReply') {
    const reply = input as ReplyInput
    return client.prepareReply(reply.postId, { body: reply.body }, action)
  }
  if (op === 'community.deletePost') {
    const deletion = input as DeletePostInput
    return client.prepareDeletePost(deletion.postId, {
      expectedRevision: deletion.expectedRevision,
      ...(deletion.unpublishedOnly ? { unpublishedOnly: true } : {}),
    }, action)
  }
  if (op === 'community.deleteReply') {
    return client.prepareDeleteReply((input as DeleteReplyInput).replyId, action)
  }
  const submission = input as SubmitInput
  if (submission.postId !== undefined) {
    const expectedRevision = submission.expectedRevision
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision <= 0) {
      return { ok: false, error: { code: 'BAD_REQUEST', retryable: false } }
    }
    return submission.retryUnchanged
      ? client.prepareRevision(submission.postId, { mode: 'retryUnchanged', expectedRevision }, action)
      : client.prepareRevision(submission.postId, {
          mode: 'revise',
          expectedRevision,
          ...(submission.category ? { category: submission.category } : {}),
          ...(submission.title === undefined ? {} : { title: submission.title }),
          ...(submission.body === undefined ? {} : { body: submission.body }),
        }, action)
  }
  if (!submission.draftId || !submission.category || submission.title === undefined || submission.body === undefined) {
    return { ok: false, error: { code: 'BAD_REQUEST', retryable: false } }
  }
  return client.prepareFirstPost({
    draftId: submission.draftId,
    category: submission.category,
    title: submission.title,
    body: submission.body,
  }, action)
}

function receipt<Op extends CommunityWriteOperation>(op: Op, value: unknown): Outcome<Op> {
  if (op === 'community.createReply') {
    const received = value as { reply: { replyId: string, nickname: string, body: string, publishedAtMs: number, mine?: true }, replyCount: number }
    return {
      status: 'saved',
      data: {
        reply: {
          replyId: received.reply.replyId,
          nickname: received.reply.nickname,
          body: received.reply.body,
          publishedAtMs: received.reply.publishedAtMs,
          ...(received.reply.mine === true ? { mine: true as const } : {}),
        },
        replyCount: received.replyCount,
      },
    } as Outcome<Op>
  }
  if (op === 'community.submitPost') {
    const published = value as { postId: string, revision: number, submittedAtMs: number, state: 'published', publishedAtMs: number }
    return {
      status: 'saved',
      data: {
        postId: published.postId,
        revision: published.revision,
        submittedAtMs: published.submittedAtMs,
        state: published.state,
        publishedAtMs: published.publishedAtMs,
      },
    } as Outcome<Op>
  }
  return { status: 'saved', data: { removed: true } } as Outcome<Op>
}

export function createHubCommunityWriter(
  runtime: HubCommunityWriterRuntime,
  now = Date.now,
): CommunityConfirmationFactory {
  const { identity, client } = runtime
  let active: object | undefined
  // R7 的动作键在 `prepare` 时就锁定，重复 `prepare` 同键会得到 CONFLICT。
  // 因此把句柄按命令对象缓存：同一条命令再次确认时复用原句柄，只有新命令才重新准备。
  const handles = new WeakMap<object, ConfirmedAction<unknown>>()
  const actionsByCommand = new WeakMap<object, { readonly key: string, readonly startedAtMs: number }>()

  function createConfirmation(onChange: (state: ConfirmationState) => void) {
    let current: object | undefined
    let disposed = false
    let running: { cancel: () => void } | undefined

    const unsubscribe = identity.subscribe((snapshot) => {
      if (current && snapshot.prompt) {
        onChange({ busy: true, prompt: snapshot.prompt })
      }
    })

    async function confirm<Op extends CommunityWriteOperation>(
      source: WriteCommand<Op> | WritePreparation<Op>,
      authorize?: (sessionToken: string) => string | undefined,
    ): Promise<Outcome<Op>> {
      if (disposed || current) {
        return { status: 'ignored' }
      }
      if (active || identity.getSnapshot().prompt) {
        return { status: 'failed', message: '另一项操作正在确认，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
      }
      const op = source.op
      if ('prepare' in source) {
        return { status: 'failed', message: '当前服务暂未开放该操作。', error: { code: 'UNAVAILABLE', retryable: true } }
      }
      if (op === 'community.submitPost') {
        const rich = richContent(source.input as SubmitInput)
        if (rich) {
          return { status: 'failed', message: rich, error: { code: 'BAD_REQUEST', retryable: false } }
        }
      }
      const turn = {}
      current = active = turn
      const relevant = () => current === turn && !disposed
      onChange({ busy: true, prompt: null })

      try {
        const access = await identity.ensureSession(actions[op])
        if (!relevant()) {
          return { status: 'ignored' }
        }
        if (access.status === 'busy') {
          return { status: 'failed', message: '另一项操作正在确认，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
        }
        if (access.status === 'failed') {
          return { status: 'failed', message: '暂时无法核验登录状态，请稍后重试。', error: access.error }
        }
        if (access.status !== 'ready') {
          return { status: access.status }
        }

        const { sessionToken } = access.credential
        if (identity.currentCredential()?.sessionToken !== sessionToken) {
          return { status: 'failed', message: '登录已失效。请再次确认并重新登录。', error: { code: 'AUTH_REQUIRED', retryable: false } }
        }
        const denied = authorize?.(sessionToken)
        if (denied) {
          return { status: 'failed', message: denied, error: { code: 'FORBIDDEN', retryable: false } }
        }

        // 原命令已有句柄时直接复用；新命令才取动作键并准备一次。
        let handle = handles.get(source)
        if (!handle) {
          const key = runtime.createActionKey()
          if (!key) {
            return { status: 'failed', message: '暂时无法完成操作，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
          }
          const action = { key, startedAtMs: now() }
          const prepared = prepare(client, op, source.input, action)
          if (!prepared.ok || !prepared.value) {
            const error = cloudError(prepared.error ?? { code: 'BAD_REQUEST', retryable: false })
            return { status: 'failed', message: describeWriteError(error, op), error }
          }
          handle = prepared.value
          handles.set(source, handle)
          actionsByCommand.set(source, action)
        }

        const task = client.confirm(handle)
        running = task
        const result = await task.result
        running = undefined
        if (!relevant()) {
          return { status: 'ignored' }
        }
        if (result.attribution === 'confirmed') {
          return receipt(op, result.receipt)
        }
        // 只有结果未知才把动作记到命令上，让页面保留原输入并提示再次确认；
        // 再次确认会命中上面的句柄缓存，用原动作键重试，不会换键补发。
        if (result.attribution === 'unknown') {
          const action = actionsByCommand.get(source)
          if (action) {
            source.attempt = { mutation: { requestId: action.key, startedAtMs: action.startedAtMs }, nickname: '', uncertain: true }
          }
        }
        const error = cloudError(result.error)
        return { status: 'failed', message: describeWriteError(error, op), error }
      }
      catch {
        return { status: 'failed', message: '暂时无法完成操作，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
      }
      finally {
        if (active === turn) {
          active = undefined
        }
        if (relevant()) {
          current = undefined
          onChange({ busy: false, prompt: null })
        }
        if (disposed) {
          unsubscribe()
        }
      }
    }

    function login() {
      void identity.login()
    }

    function cancelLogin() {
      identity.cancelLogin()
    }

    function dispose() {
      disposed = true
      running?.cancel()
      running = undefined
      if (active === current) {
        active = undefined
      }
      unsubscribe()
    }

    return { confirm, login, cancelLogin, dispose }
  }

  return createConfirmation
}
