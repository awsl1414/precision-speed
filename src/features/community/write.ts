import type { CommunityDataByOperation, CommunityInputByOperation, CommunityMutationOperation } from '../../../shared/cloud/community.ts'
import type { CloudFailureV1, CloudMutationV1, CloudRequestV1 } from '../../../shared/cloud/index.ts'
import type { createWechatCloud } from '../../platform/wechat/cloud.ts'
import type { createIdentityClient, EnsureSessionResult, IdentityAction, IdentityPrompt } from '../identity/index.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { serviceUnavailable } from '../service-availability/copy.ts'
import { hasFields, isInteger, isReply, isText, isTimestamp } from './index.ts'

type Operation = CommunityMutationOperation
type TextSubmission = CommunityInputByOperation['community.submitPost']
export type PostSubmissionInput = TextSubmission
type WriteInputs = Omit<CommunityInputByOperation, 'community.submitPost'> & { 'community.submitPost': PostSubmissionInput }
type TextSubmissionReceipt = CommunityDataByOperation['community.submitPost']
type WriteData = Omit<CommunityDataByOperation, 'community.submitPost'> & {
  'community.submitPost': TextSubmissionReceipt | (Omit<TextSubmissionReceipt, 'state' | 'publishedAtMs'> & { state: 'pending' })
}
type Data<Op extends Operation> = WriteData[Op]
type Identity = ReturnType<typeof createIdentityClient>
type WriteFailure = CloudFailureV1['error']

export type CommunityWriteOperation = Operation

export interface WriteCommand<Op extends Operation> {
  readonly op: Op
  readonly input: WriteInputs[Op]
  attempt?: { mutation: CloudMutationV1, nickname: string, uncertain: boolean }
}

export interface WritePreparation<Op extends Operation> {
  readonly op: Op
  readonly prepare: (access: Extract<EnsureSessionResult, { status: 'ready' }>) => Promise<WriteCommand<Op> | { message: string }>
}

export type Outcome<Op extends Operation>
  = | { status: 'saved', data: Data<Op> }
    | { status: 'failed', message: string, error?: WriteFailure }
    | { status: 'confirm-again' | 'cancelled' | 'ignored' }

const actions = {
  'community.submitPost': 'publish-post',
  'community.createReply': 'reply',
  'community.deletePost': 'delete-community-content',
  'community.deleteReply': 'delete-community-content',
} as const satisfies Record<Operation, IdentityAction>

function isRemoved(value: unknown): value is { removed: true } {
  return hasFields(value, ['removed']) && value.removed === true
}

function isPostReceipt(value: unknown, input: PostSubmissionInput): value is Data<'community.submitPost'> {
  return hasFields(value, ['postId', 'revision', 'state', 'submittedAtMs'], ['publishedAtMs'])
    && isText(value.postId) && isInteger(value.revision) && value.revision > 0 && isTimestamp(value.submittedAtMs)
    && (input.imageIds.length
      ? value.state === 'pending' && !('publishedAtMs' in value)
      : value.state === 'published' && isTimestamp(value.publishedAtMs) && value.publishedAtMs >= value.submittedAtMs)
}

const validators: { [Op in Operation]: (value: unknown, input: WriteInputs[Op]) => value is Data<Op> } = {
  'community.submitPost': isPostReceipt,
  'community.createReply': (value): value is Data<'community.createReply'> =>
    hasFields(value, ['reply', 'replyCount']) && isReply(value.reply) && value.reply.mine === true
    && isInteger(value.replyCount) && value.replyCount > 0,
  'community.deletePost': isRemoved,
  'community.deleteReply': isRemoved,
}

const idPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let sequence = 0

export function newCommunityId() {
  return `community-${idPrefix}-${++sequence}`
}

export function communityCommand<Op extends Operation>(op: Op, input: WriteInputs[Op]): WriteCommand<Op> {
  return { op, input }
}

/**
 * Hub 未交付帖子附件（图片、测速记录）时的统一说法。
 * 能力缺失不是用户填错，重试也不会成功，因此不给「请检查填写内容」或「稍后重试」这类指向。
 */
function notImplemented(what: string): string {
  return `随帖附带${what}的能力尚未实现，本次提交已被拒绝。请移除${what}后重新提交。`
}

/** 只有附件字段的 `unsupported` 是「帖子附件能力未交付」；其他字段的拒绝仍由各自文案负责。 */
const attachmentFields = ['imageIds', 'scoreReport']

export function describePostScoreError(error: WriteFailure): string {
  const issues = error.issues?.filter(({ field }) => field === 'scoreReport' || field.startsWith('scoreReport.'))
  // `unsupported` 与「这条记录本身被拒」是两件事：前者换哪条记录都一样，不能让用户反复改输入。
  if (issues?.some(issue => issue.reason === 'unsupported')) {
    return notImplemented('测速记录')
  }
  if (error.code === 'INVALID_SCORE' || error.code === 'SCORE_EXPIRED' || (error.code === 'BAD_REQUEST' && issues?.length)) {
    return '这条测速记录无法使用。请更换或移除测速记录后重新确认。'
  }
  return ''
}

export function describeWriteError(error: WriteFailure, op: Operation): string {
  if (op === 'community.submitPost') {
    const scoreError = describePostScoreError(error)
    if (scoreError) {
      return scoreError
    }
  }
  const body = op === 'community.createReply' ? '回复正文' : '正文'
  const labels: Record<string, string> = { category: '分类', title: '标题', body, topics: '话题', imageIds: '图片', scoreReport: '测速记录' }
  const issues = error.issues ?? []
  const labelOf = (issue: { readonly field: string }) => labels[issue.field]
  const fields = issues.map(labelOf).filter(field => typeof field === 'string').join('、')
  const unsupported = issues.filter(issue => issue.reason === 'unsupported' && attachmentFields.includes(issue.field)).map(labelOf).filter(field => typeof field === 'string').join('、')

  switch (error.code) {
    case 'BAD_REQUEST':
      // 富内容被服务端判为未知或非法字段时，按问题字段指向用户可修改的位置，
      // 不推断成“功能未开放”或替用户剥离内容。`unsupported` 是唯一的例外：
      // 它说明平台能力未交付，指向「填写内容」会让用户一直改自己本来就对的内容。
      if (unsupported) {
        return notImplemented(unsupported)
      }
      return fields ? `请检查${fields}的填写内容。` : '提交内容有误，请检查后重试。'
    // 配图已由 Hub 受理；`not_implemented` 现在只剩随帖测速记录这类未交付能力。
    case 'NOT_IMPLEMENTED': return notImplemented(unsupported || '随帖测速记录')
    case 'CONTENT_REJECTED': return `${fields || '内容'}未通过审核，请修改后重新确认。`
    case 'REVIEW_UNAVAILABLE': return `${fields || '内容'}暂时无法审核，已保留草稿。请稍后重试。`
    case 'AUTH_REQUIRED': return '登录已失效。请再次确认并重新登录。'
    case 'FORBIDDEN': return '当前账号无权执行此操作。'
    case 'NOT_FOUND': return '内容已不可用，或当前账号无权操作。'
    case 'CONFLICT': return '内容状态已变化。请查看最新状态后重新确认。'
    case 'REQUEST_EXPIRED': return '本次请求已过期。请先在社区查看是否已发布或删除。'
    case 'RATE_LIMITED': return '操作过于频繁，请稍后重试。'
    case 'UPLOAD_EXPIRED': return '图片上传已过期，请重新确认后上传。'
    case 'MEDIA_INVALID': return '图片不可用，请检查配图后重新确认。'
    default: return '暂时无法完成操作，请稍后重试。'
  }
}

export interface ConfirmationState {
  busy: boolean
  prompt: IdentityPrompt | null
}

export type CommunityConfirmationFactory = ReturnType<typeof createCommunityWriter>
export type CommunityConfirmation = ReturnType<CommunityConfirmationFactory>

export function createCommunityWriter(
  identity: Identity,
  call: ReturnType<typeof createWechatCloud>['call'],
  now = Date.now,
  newId = newCommunityId,
) {
  let active: object | undefined

  return function createConfirmation(onChange: (state: ConfirmationState) => void) {
    let current: object | undefined
    let prompt: IdentityPrompt | null = null
    let disposed = false
    let checkingIdentity = false

    function cancelLogin() {
      if (prompt && current && active === current) {
        identity.cancelLogin()
      }
    }

    const unsubscribe = identity.subscribe((snapshot) => {
      if (checkingIdentity && active === current && current) {
        prompt = snapshot.prompt
        if (disposed) {
          cancelLogin()
        }
        else {
          onChange({ busy: true, prompt })
        }
      }
    })

    async function confirm<Op extends Operation>(
      source: WriteCommand<Op> | WritePreparation<Op>,
      authorize?: (sessionToken: string) => string | undefined,
    ): Promise<Outcome<Op>> {
      if (disposed || current) {
        return { status: 'ignored' }
      }
      if (active || identity.getSnapshot().prompt) {
        return { status: 'failed', message: '另一项操作正在确认，请稍后重试。' }
      }

      const turn = {}
      current = active = turn
      const relevant = () => current === turn && !disposed
      checkingIdentity = true
      onChange({ busy: true, prompt: null })

      try {
        const access = await identity.ensureSession(actions[source.op])
        checkingIdentity = false
        if (!relevant()) {
          return { status: 'ignored' }
        }
        if (access.status === 'busy') {
          return { status: 'failed', message: '另一项操作正在确认，请稍后重试。' }
        }
        if (access.status === 'failed') {
          return { status: 'failed', message: '暂时无法核验登录状态，请稍后重试。' }
        }
        if (access.status !== 'ready') {
          return { status: access.status }
        }

        const { sessionToken } = access.credential
        if ('prepare' in source && (identity.currentSession().status !== 'valid' || identity.currentCredential()?.sessionToken !== sessionToken)) {
          return { status: 'failed', message: '登录已失效。请再次确认并重新登录。' }
        }
        const command = 'prepare' in source ? await source.prepare(access) : source
        if (!relevant()) {
          return { status: 'ignored' }
        }
        if ('message' in command) {
          return command.message ? { status: 'failed', message: command.message } : { status: 'cancelled' }
        }
        const session = identity.currentSession()
        if (session.status !== 'valid' || identity.currentCredential()?.sessionToken !== sessionToken) {
          return { status: 'failed', message: '登录已失效。请再次确认并重新登录。' }
        }
        const denied = authorize?.(sessionToken)
        if (denied) {
          return { status: 'failed', message: denied }
        }
        const { nickname } = session.identity
        if (command.attempt && command.attempt.nickname !== nickname) {
          return { status: 'failed', message: '请使用最初提交此操作的微信账号继续确认。' }
        }

        const attempt = command.attempt ??= {
          mutation: { requestId: newId(), startedAtMs: now() },
          nickname,
          uncertain: false,
        }
        const wasUncertain = attempt.uncertain
        attempt.uncertain = true
        const request = { v: 1, op: command.op, input: command.input, sessionToken, mutation: attempt.mutation } satisfies CloudRequestV1<Op, WriteInputs[Op]>

        try {
          const response = await call<Data<Op>>(request, (value): value is Data<Op> => validators[command.op](value, command.input))
          const credentialChanged = identity.currentCredential()?.sessionToken !== sessionToken
          if (!response.ok && response.error.code === 'AUTH_REQUIRED') {
            attempt.uncertain = wasUncertain
            identity.invalidateSession(sessionToken)
          }
          if (!relevant()) {
            return { status: 'ignored' }
          }
          if (credentialChanged) {
            return { status: 'failed', message: '本次操作的登录已失效。请重新登录后确认结果。' }
          }
          if (!response.ok) {
            const { error } = response
            if (error.code !== 'UNAVAILABLE' && error.code !== 'RATE_LIMITED' && error.code !== 'AUTH_REQUIRED') {
              attempt.uncertain = error.code === 'REQUEST_EXPIRED' && wasUncertain
            }
            return { status: 'failed', error, message: describeWriteError(error, command.op) }
          }
          attempt.uncertain = false
          return { status: 'saved', data: response.data }
        }
        catch (error) {
          if (!relevant()) {
            return { status: 'ignored' }
          }
          if (error instanceof WechatCloudError && error.reason === 'not-configured') {
            attempt.uncertain = wasUncertain
            return { status: 'failed', message: serviceUnavailable('社区') }
          }
          return { status: 'failed', message: '暂时无法确认提交结果。请原样重试，避免重复提交。' }
        }
      }
      finally {
        if (active === turn) {
          active = undefined
        }
        if (relevant()) {
          current = undefined
          prompt = null
          onChange({ busy: false, prompt })
        }
        if (disposed) {
          unsubscribe()
        }
      }
    }

    function login() {
      if (prompt && current && active === current) {
        void identity.login()
      }
    }

    function dispose() {
      disposed = true
      cancelLogin()
      if (!checkingIdentity) {
        if (active === current) {
          active = undefined
        }
        unsubscribe()
      }
    }

    return { confirm, login, cancelLogin, dispose }
  }
}
