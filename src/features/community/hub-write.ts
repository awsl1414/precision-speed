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
 * 不在客户端剥离或改写；Hub 判定为未知或非法的字段按错误码如实反馈，不把拒绝伪装成成功。
 *
 * 页面有两种确认来源：`WriteCommand` 直接可发送；`WritePreparation` 要先用会话凭据
 * 在本地准备（典型是上传图片换成 `imageIds`）才能得到命令。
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
  // 因此把句柄按对象缓存（原始 source 与它解析出的命令都登记）：同一次确认再次到来时
  // 复用原句柄，只有新命令才重新准备。
  const handles = new WeakMap<object, ConfirmedAction<unknown>>()
  const actionsByCommand = new WeakMap<object, { readonly key: string, readonly startedAtMs: number }>()
  // 准备结果也按准备对象缓存：重复准备会换动作键，等于换一条新写入，重试就可能发两帖。
  const commands = new WeakMap<object, WriteCommand<CommunityWriteOperation>>()

  function createConfirmation(onChange: (state: ConfirmationState) => void) {
    let current: object | undefined
    let disposed = false
    let running: { cancel: () => void } | undefined
    let reportedBusy = false

    // 只在提交占用真正变化时上报：取消登录、会话过期这类没发出写入的路径
    // 不产生 `busy` 事件，页面也就不会在登录弹层背后看到「处理中」。
    function reportBusy(busy: boolean) {
      if (reportedBusy === busy) {
        return
      }
      reportedBusy = busy
      onChange({ busy })
    }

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
      const turn = {}
      current = active = turn
      const relevant = () => current === turn && !disposed

      // 真正发写请求的一段。登录校验不在这里：它由动作目录声明、由 gate 统一执行，
      // 页面入口用的是同一个 gate，所以登录成功后能直接接着发出去，不需要用户再点一次。
      async function commit(credential: IdentityCredential): Promise<Outcome<Op>> {
        const { sessionToken } = credential
        // 提交占用从真正发写入这段才置位：登录提示由身份面的 `prompt` 表示，
        // 两者混用时按钮会在登录弹层后面被一并禁用。
        reportBusy(true)
        if (identity.currentCredential()?.sessionToken !== sessionToken) {
          return { status: 'failed', message: authFailureMessage({ code: 'AUTH_REQUIRED', retryable: false }), error: { code: 'AUTH_REQUIRED', retryable: false } }
        }

        // 准备工作（上传配图换 `imageIds`）依赖会话凭据，所以排在 `ensureSession` 之后；
        // 它又必须早于 `authorize`：页面在 authorize 里才拿到最终命令，并据它登记「提交中」的草稿。
        let command: WriteCommand<CommunityWriteOperation>
        if ('prepare' in source) {
          const resolved = commands.get(source)
          if (resolved) {
            command = resolved
          }
          else {
            // 准备的回调签名要 `EnsureSessionResult` 交出的 `ready` 形状，凭据在 gate 里已核验过。
            const next = await source.prepare({ status: 'ready', credential })
            if (!relevant()) {
              return { status: 'ignored' }
            }
            if ('message' in next) {
              // 空文案是页面约定：用户取消上传，不是失败，草稿保留。
              if (!next.message) {
                return { status: 'cancelled' }
              }
              // 准备阶段的拒绝只带文案，没有结构化错误码，这里只按「输入没能组装成写入」归类；
              // 文案原样交给页面，不改写成「暂时无法完成该操作」这种指不出原因的说法。
              return { status: 'failed', message: next.message, error: { code: 'BAD_REQUEST', retryable: false } }
            }
            command = next
            commands.set(source, command)
          }
        }
        else {
          command = source
        }

        const denied = authorize?.(sessionToken)
        if (denied) {
          return { status: 'failed', message: denied, error: { code: 'FORBIDDEN', retryable: false } }
        }

        // 已有句柄时直接复用；新命令才取动作键并准备一次。
        // 按原始 `source` 查是必需的：带图发帖第一次确认拿到的是准备对象，它解析出的命令
        // 缓存在 `commands` 里，但句柄也要能从准备对象命中，否则同一次确认会重新走 `prepare`。
        let handle = handles.get(source) ?? handles.get(command)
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
          // 句柄按原始 `source`（可能是准备对象）登记：同一次确认再次到来时不会重新准备，
          // 动作键因此不变。同时按解析出的命令登记，因为页面重试时手里只有那条命令。
          handles.set(source, handle)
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
          reportBusy(false)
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
    }

    return { confirm, login, cancelLogin, dispose }
  }

  return createConfirmation
}
