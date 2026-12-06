import type { HubFailure } from '../../platform/hub/failure.ts'
import type { IdentityCredential } from '../identity/contracts.ts'
import type { IdentityGate } from '../identity/gate.ts'
import type { HubCommunityIdentity } from '../identity/hub-identity.ts'
import type { HubCommunityClient } from './hub-r7-client.ts'
import type { TopicChoice } from './hub-r7-contract.ts'
import type { ConfirmedAction } from './hub-r7-ledger.ts'
import type { CommunityFailure } from './hub-r7-response.ts'
import type { ScoreReport } from './score-report.ts'
import type { CommunityConfirmationFactory, CommunityWriteOperation, ConfirmationState, Outcome, WriteCommand, WritePreparation } from './write.ts'
import { authFailureMessage } from '../identity/copy.ts'
import { declareAction } from '../identity/gate.ts'
import { hubErrorCodes } from './hub-read.ts'
import { describeWriteError } from './write.ts'

/**
 * 把页面现有的云写入命令翻译成 R7 的“准备—确认”流程。
 *
 * 迁移页面继续用 `communityCommand(op, input)` 组装意图，确认时由这里选取动作键、
 * 生成 R7 spec 并交给 `client.confirm`。页面不感知动作键、版本和回执形状，
 * 也不会绕过 R7 的一次性确认语义。
 *
 * 只覆盖 R7 的写操作。页面提交的话题、图片与测速记录按既有 DTO 形状原样透传，
 * 不在客户端剥离或改写：Hub 目前只实现了话题字段，图片与测速记录由 Hub 判定
 * 未知字段并拒绝本次提交，页面再按错误码如实反馈，不把拒绝伪装成成功。
 */

interface SubmitInput {
  readonly draftId?: string
  readonly category?: 'networkExperience' | 'broadbandPlan'
  readonly title?: string
  readonly body?: string
  readonly imageIds?: readonly string[]
  readonly topics?: readonly TopicChoice[]
  readonly scoreReport?: ScoreReport
  readonly postId?: string
  readonly expectedRevision?: number
  readonly retryUnchanged?: boolean
  readonly reuseConfirmedAttachment?: boolean
}

interface ReplyInput { readonly postId: string, readonly body: string }
interface DeletePostInput { readonly postId: string, readonly expectedRevision: number, readonly unpublishedOnly?: true }
interface DeleteReplyInput { readonly replyId: string }

/** 写操作对应的社区动作：登录要求由动作目录声明，写入器不另判一套。 */
const gateActions: Record<CommunityWriteOperation, 'community.publishPost' | 'community.reply' | 'community.delete'> = {
  'community.submitPost': 'community.publishPost',
  'community.createReply': 'community.reply',
  'community.deletePost': 'community.delete',
  'community.deleteReply': 'community.delete',
}

const codes = hubErrorCodes

function pageFailure(failure: CommunityFailure): HubFailure {
  return {
    code: codes[failure.code],
    retryable: failure.retryable,
    ...(failure.issues?.length ? { issues: failure.issues } : {}),
  }
}

/** 页面提交的附带内容按既有字段名透传；空话题与空图片集不发，缺省即“没有”。 */
function attachments(input: SubmitInput) {
  return {
    ...(input.topics?.length ? { topics: input.topics } : {}),
    ...(input.imageIds?.length ? { imageIds: input.imageIds } : {}),
    ...(input.scoreReport ? { scoreReport: input.scoreReport } : {}),
  }
}

export interface HubCommunityWriterRuntime {
  readonly identity: HubCommunityIdentity
  /** 唯一登录拦截点；与页面入口用的是同一个实例。 */
  readonly gate: IdentityGate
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
          ...attachments(submission),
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
    ...attachments(submission),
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
  const { identity, client, gate } = runtime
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
        return { status: 'failed', message: '暂时无法完成该操作，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
      }
      // 过了这一步就只剩命令；闭包里再用 `source` 会丢掉上面的类型收窄。
      const command: WriteCommand<Op> = source
      const turn = {}
      current = active = turn
      const relevant = () => current === turn && !disposed
      onChange({ busy: true, prompt: null })

      // 真正发写请求的一段。登录校验不在这里：它由动作目录声明、由 gate 统一执行，
      // 页面入口用的是同一个 gate，所以登录成功后能直接接着发出去，不需要用户再点一次。
      async function commit(credential: IdentityCredential): Promise<Outcome<Op>> {
        const { sessionToken } = credential
        if (identity.currentCredential()?.sessionToken !== sessionToken) {
          return { status: 'failed', message: authFailureMessage({ code: 'AUTH_REQUIRED', retryable: false }), error: { code: 'AUTH_REQUIRED', retryable: false } }
        }
        const denied = authorize?.(sessionToken)
        if (denied) {
          return { status: 'failed', message: denied, error: { code: 'FORBIDDEN', retryable: false } }
        }

        // 原命令已有句柄时直接复用；新命令才取动作键并准备一次。
        let handle = handles.get(command)
        if (!handle) {
          const key = runtime.createActionKey()
          if (!key) {
            return { status: 'failed', message: '暂时无法完成操作，请稍后重试。', error: { code: 'UNAVAILABLE', retryable: true } }
          }
          const action = { key, startedAtMs: now() }
          const prepared = prepare(client, op, command.input, action)
          if (!prepared.ok || !prepared.value) {
            const error = pageFailure(prepared.error ?? { code: 'BAD_REQUEST', retryable: false })
            return { status: 'failed', message: describeWriteError(error, op), error }
          }
          handle = prepared.value
          handles.set(command, handle)
          actionsByCommand.set(command, action)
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
          const action = actionsByCommand.get(command)
          if (action) {
            command.attempt = { actionKey: action.key, startedAtMs: action.startedAtMs, nickname: '', uncertain: true }
          }
        }
        const error = pageFailure(result.error)
        return { status: 'failed', message: describeWriteError(error, op), error }
      }

      try {
        const execution = await gate.execute(declareAction(gateActions[op]), async (credential) => {
          if (!credential) {
            const error: HubFailure = { code: 'AUTH_REQUIRED', retryable: false }
            return { status: 'failed' as const, message: authFailureMessage(error), error }
          }
          const outcome = await commit(credential)
          return outcome
        })
        if (!relevant()) {
          return { status: 'ignored' }
        }
        if (execution.status === 'ready') {
          return execution.value
        }
        if (execution.status === 'failed') {
          return { status: 'failed', message: execution.message, error: execution.error }
        }
        if (execution.status === 'busy') {
          return { status: 'failed', message: execution.message, error: { code: 'UNAVAILABLE', retryable: true } }
        }
        return { status: 'cancelled' }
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
