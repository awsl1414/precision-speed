import type { CommunityDataByOperation, CommunityInputByOperation, CommunityMutationOperation } from '../../../shared/cloud/community.ts'
import type { CloudFailureV1, CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { EnsureSessionResult, IdentityPrompt } from '../identity/contracts.ts'

type Operation = CommunityMutationOperation
type TextSubmission = CommunityInputByOperation['community.submitPost']
export type PostSubmissionInput = TextSubmission
type WriteInputs = Omit<CommunityInputByOperation, 'community.submitPost'> & { 'community.submitPost': PostSubmissionInput }
type TextSubmissionReceipt = CommunityDataByOperation['community.submitPost']
type WriteData = Omit<CommunityDataByOperation, 'community.submitPost'> & {
  'community.submitPost': TextSubmissionReceipt | (Omit<TextSubmissionReceipt, 'state' | 'publishedAtMs'> & { state: 'pending' })
}
type Data<Op extends Operation> = WriteData[Op]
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

/**
 * 写操作的确认句柄。页面只经它提交意图：`confirm` 返回业务结果，
 * `login`/`cancelLogin` 只驱动登录提示，`dispose` 释放订阅并忽略迟到回包。
 */
export interface CommunityConfirmation {
  readonly confirm: <Op extends Operation>(
    source: WriteCommand<Op> | WritePreparation<Op>,
    authorize?: (sessionToken: string) => string | undefined,
  ) => Promise<Outcome<Op>>
  readonly login: () => void
  readonly cancelLogin: () => void
  readonly dispose: () => void
}

export type CommunityConfirmationFactory = (onChange: (state: ConfirmationState) => void) => CommunityConfirmation
