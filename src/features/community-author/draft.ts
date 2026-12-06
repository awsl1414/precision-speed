import type { ContractIssue } from '../../platform/hub/contract.ts'
import type { DraftTopic, DraftTopics, TopicSubmission } from '../community-hashtags/draft-topics.ts'
import type { CommunityBoundDraftImage, CommunityMediaDraft } from '../community-media/index.ts'
import type { ScoreReportAttachment } from '../community/score-report.ts'
import type { TextPostDraft } from '../community/text-draft.ts'
import type { CommunityConfirmationFactory, PostSubmissionInput } from '../community/write.ts'
import type { IdentitySurface } from '../identity/contracts.ts'
import type { AuthorDraftPost, AuthorPostDetail } from './contracts.ts'
import type { ScoreAttachmentCandidate } from './score-attachment.ts'
import type { CommunityAuthorSource } from './sources.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { toTopicSubmissions } from '../community-hashtags/draft-topics.ts'
import { validatePostDraft } from '../community/text-draft.ts'
import { communityCommand, describePostScoreError, newCommunityId } from '../community/write.ts'
import { authFailureMessage } from '../identity/copy.ts'
import { describeAuthorReadError } from './client.ts'
import { authorStateLabels, isReviewFailure } from './contracts.ts'

type Input = PostSubmissionInput
type Command = ReturnType<typeof communityCommand<'community.submitPost'>>
type RevisionDetail = Extract<AuthorPostDetail, { state: 'rejected' | 'reviewUnavailable' }>
type CreateImages = (draftId: string, boundImages?: readonly CommunityBoundDraftImage[], expectedRevision?: number) => CommunityMediaDraft

interface DraftAttempt {
  command: Command
  outcome: 'uncertain' | 'reviewFailure' | 'conflict' | 'expired'
  issues?: readonly ContractIssue[]
}

interface DraftTopicIssue {
  topic: TopicSubmission
  reason: string
}

export interface AuthorDraft {
  readonly draftId: string
  readonly text: TextPostDraft
  topics?: DraftTopics
  topicIssues?: readonly DraftTopicIssue[]
  images?: CommunityMediaDraft
  scoreAttachment?: ScoreAttachmentCandidate
  confirmedAttachment?: ScoreReportAttachment
  scoreIssue?: string
  owner?: string
  ownerToken?: string
  post?: AuthorDraftPost
  attempt?: DraftAttempt
  retryInput?: Input
  rejectedInput?: Input
  rejectedTopics?: readonly TopicSubmission[]
  boundImageIds?: readonly string[]
  rejectedImageIds?: readonly string[]
  revisionMessage?: string
}

function matchesTopic(topic: DraftTopic, submitted: TopicSubmission): boolean {
  return 'topicId' in submitted ? topic.topicId === submitted.topicId : topic.topicId === undefined && topic.displayName === submitted.name
}

function toDraftTopicIssues(issues: readonly ContractIssue[], topics: readonly TopicSubmission[]): DraftTopicIssue[] {
  return issues.flatMap(({ field, index, reason }) => {
    const topic = field === 'topics' && index !== undefined ? topics[index] : undefined
    return topic ? [{ topic, reason }] : []
  })
}

export function describeDraftTopicIssue(draft: AuthorDraft, topic: DraftTopic): string {
  const issue = draft.topicIssues?.find(({ topic: submitted }) => matchesTopic(topic, submitted))
  switch (issue?.reason) {
    case 'rejected': return '名称未通过审核，请移除或更换。'
    case 'unavailable': return '暂时无法审核，请稍后重试。'
    case undefined: return ''
    default: return '话题不可用，请移除或更换。'
  }
}

type Identity = IdentitySurface
type Confirmation = ReturnType<CommunityConfirmationFactory>

const accountMessage = '请使用最初提交此草稿的微信账号。草稿已保留。'
const unknownMessage = '暂时无法确认提交结果。草稿已保留，请再次确认以查询状态。'
const expiredMessage = '原请求已过期，已查询草稿状态。请返回草稿并重新确认。'
const retryWindowMs = 7 * 24 * 60 * 60 * 1000

export function createAuthorDraft(draftId = newCommunityId(), createImages?: CreateImages): AuthorDraft {
  return { draftId, text: { category: '', title: '', body: '' }, ...(createImages ? { images: createImages(draftId) } : {}) }
}

export function authorAccount(identity: Identity): string | undefined {
  // 草稿归属需要稳定主体：Hub 用 UUID。昵称会变，只在没有主体标识时兜底。
  const account = identity.currentAccount?.()
  if (account) {
    return account
  }
  const session = identity.currentSession()
  return session.status === 'valid' ? session.identity.nickname ?? undefined : undefined
}

export function createAuthorDrafts() {
  const drafts = new Map<string, AuthorDraft>()
  let speedDraft: AuthorDraft | undefined
  return {
    pauseForSpeed(draft: AuthorDraft) {
      speedDraft = draft
      return () => {
        if (speedDraft === draft) {
          speedDraft = undefined
        }
      }
    },
    takeSpeedDraft(owner: string | undefined, token?: string) {
      if (speedDraft && (!speedDraft.ownerToken || speedDraft.ownerToken === token)
        && (speedDraft.owner === undefined || speedDraft.owner === owner)) {
        const draft = speedDraft
        speedDraft = undefined
        return draft
      }
    },
    retain(draft: AuthorDraft) {
      if (!draft.revisionMessage && (draft.attempt || isReviewFailure(draft.post))) {
        drafts.set(draft.draftId, draft)
      }
      else {
        drafts.delete(draft.draftId)
      }
    },
    unresolved(owner: string | undefined, token?: string) {
      return owner
        ? Array.from(drafts.values()).reverse().find(draft =>
            draft.owner === owner && (!draft.ownerToken || draft.ownerToken === token) && draft.attempt)
        : undefined
    },
    forPost(owner: string | undefined, postId: string, revision: number, token?: string) {
      return owner
        ? Array.from(drafts.values()).find(draft =>
            draft.owner === owner && (!draft.ownerToken || draft.ownerToken === token)
            && draft.post?.postId === postId && draft.post.revision === revision && isReviewFailure(draft.post))
        : undefined
    },
    forgetPost(postId: string) {
      for (const [draftId, draft] of drafts) {
        if (draft.post?.postId === postId) {
          draft.images?.discard()
          drafts.delete(draftId)
          if (speedDraft === draft) {
            speedDraft = undefined
          }
        }
      }
    },
  }
}

/**
 * 页面共享的草稿单例。草稿只存在本机内存：换页或重启后由作者详情重新核对，
 * 不落存储，因此不需要后端参与装配。
 */
export const authorDrafts = createAuthorDrafts()

export function canContinueAuthorPost(detail: AuthorPostDetail, saved?: AuthorDraft): detail is RevisionDetail {
  return isReviewFailure(detail) && (!!detail.revisionDraft || !!saved)
}

export function restoreAuthorRevision(
  detail: RevisionDetail,
  owner: string,
  ownerToken: string,
  createImages?: CreateImages,
  legacy?: AuthorDraft,
): AuthorDraft | undefined {
  const draftId = detail.revisionDraft?.draftId ?? legacy?.draftId
  if (!draftId || (detail.state === 'rejected' && detail.imageIds.length && !createImages)) {
    return undefined
  }
  const { category, title, body, postId, revision, state, submittedAtMs, imageIds } = detail
  const saved = legacy?.draftId === draftId && legacy.post?.postId === postId
    && legacy.post.revision === revision && legacy.post.state === state && !legacy.revisionMessage
    ? legacy
    : undefined
  if (saved?.ownerToken === ownerToken && saved.boundImageIds) {
    return saved
  }
  const topics = detail.topics.map((topic): DraftTopic => {
    const name = ('name' in topic && topic.name) ? topic.name : '已关联话题'
    const normalized = validateTopicName(name)
    return {
      displayName: name,
      normalizedName: 'topicId' in topic ? topic.topicId : normalized.ok ? normalized.normalizedName : name,
      ...('topicId' in topic ? { topicId: topic.topicId } : {}),
    }
  })
  const submittedTopics = toTopicSubmissions(topics)
  const input = { draftId, postId, expectedRevision: revision, category, title, body, imageIds }
  const rejectedImageIds = detail.issues.flatMap(({ field, index }) =>
    state === 'rejected' && field === 'imageIds' && index !== undefined ? [imageIds[index]] : [])
  const boundImages = imageIds.map((imageId): CommunityBoundDraftImage => ({
    localImageId: imageId,
    imageId,
    status: 'bound',
    ...(rejectedImageIds.includes(imageId) ? { issue: true } : {}),
  }))
  const draft: AuthorDraft = {
    ...createAuthorDraft(draftId),
    text: { category, title, body },
    owner,
    ownerToken,
    post: { postId, revision, state, submittedAtMs },
    topics,
    topicIssues: toDraftTopicIssues(detail.issues, submittedTopics),
    confirmedAttachment: detail.attachment,
    boundImageIds: imageIds,
    rejectedImageIds,
    images: createImages?.(draftId, boundImages, detail.revision),
  }
  if (state === 'rejected') {
    draft.rejectedInput = input
    draft.rejectedTopics = draft.topicIssues?.map(issue => issue.topic)
    if (saved) {
      Object.assign(draft.text, saved.text)
      draft.topics = saved.topics ?? topics
      draft.scoreAttachment = detail.attachment ? undefined : saved.scoreAttachment
    }
  }
  else {
    // 附件只能通过私存记录的 `resultId` 引用（契约第 6 节）。本机历史里的草稿没有服务端 ID，
    // 因此这里不再把旧报告整体重发，只保留「复用已确认附件」这一条真实可用的路径。
    draft.retryInput = saved?.retryInput ?? (detail.revisionDraft
      ? { ...input, retryUnchanged: true }
      : {
          ...input,
          topics: submittedTopics,
          ...(detail.attachment ? { reuseConfirmedAttachment: true } : {}),
        })
  }
  if (saved?.attempt?.command.input.expectedRevision === revision) {
    draft.attempt = saved.attempt
  }
  return draft
}

export function prepareAuthorDraft(draft: AuthorDraft): { input: Input } | { error: string } {
  if (draft.revisionMessage) {
    return { error: draft.revisionMessage }
  }
  if (draft.attempt) {
    return { input: draft.attempt.command.input }
  }
  if (draft.post?.state === 'reviewUnavailable' && draft.retryInput) {
    return { input: draft.retryInput }
  }
  const validation = validatePostDraft(draft.draftId, draft.text)
  if ('error' in validation) {
    return validation
  }
  const { post, rejectedInput, scoreAttachment } = draft
  const input = {
    ...validation.input,
    topics: toTopicSubmissions(draft.topics ?? []),
    ...(scoreAttachment ? { scoreReport: Object.freeze({ ...scoreAttachment.report }) } : {}),
  }
  if (post && !isReviewFailure(post)) {
    return { error: `帖子${authorStateLabels[post.state]}。` }
  }
  const rejectedImages = draft.rejectedImageIds
  // 服务端按有序 `imageIds` 的零基 `index` 判不合格时只标那一张；其余已就绪项必须保留，
  // 所以这里要求用户先替换或移除被标的图，不自动剥图重发。
  if (draft.images?.getSnapshot().images.some(image => image.issue === true && image.status !== 'bound')) {
    return { error: '请先移除或更换未通过审核的图片。' }
  }
  if (rejectedImages?.length && draft.images?.getSnapshot().images.some(image =>
    image.status === 'bound' && rejectedImages.includes(image.imageId))) {
    return { error: '请先移除或更换未通过审核的图片。' }
  }
  if (post?.state === 'rejected' && rejectedInput?.title === input.title && rejectedInput.body === input.body) {
    const rejectedTopicChanged = draft.rejectedTopics?.some(topic => !draft.topics?.some(selected => matchesTopic(selected, topic)))
    if (!rejectedTopicChanged && !rejectedImages?.length) {
      return { error: '请先修改未通过审核的内容。' }
    }
  }
  return { input: post
    ? { ...input, postId: post.postId, expectedRevision: post.revision, ...(draft.confirmedAttachment ? { reuseConfirmedAttachment: true } : {}) }
    : input }
}

function postCommand(input: Input, imageIds = input.imageIds): Command {
  return communityCommand('community.submitPost', Object.freeze({
    ...input,
    ...(input.retryUnchanged ? {} : { topics: Object.freeze((input.topics ?? []).map(topic => Object.freeze({ ...topic }))) }),
    imageIds: Object.freeze([...imageIds]),
  }))
}

/** 附件快照只有三项读数（契约第 6 节），旧模型里的节点与网络制式已不参与比对。 */
function matchesAttachment(attachment: ScoreReportAttachment | undefined, expected: Pick<ScoreReportAttachment, 'downloadBps' | 'uploadBps' | 'latencyMs'>): boolean {
  return !!attachment && attachment.downloadBps === expected.downloadBps && attachment.uploadBps === expected.uploadBps
    && attachment.latencyMs === expected.latencyMs
}

function reviewMessage(state: AuthorDraftPost['state']): string {
  return state === 'rejected'
    ? '内容未通过审核，请修改后重新确认。'
    : '审核暂不可用。草稿已保留，请稍后重新确认。'
}

export function createAuthorDraftSubmission({
  identity,
  author,
  confirmation,
  retain,
  now = Date.now,
}: {
  identity: Identity
  author: Pick<CommunityAuthorSource, 'draftStatus' | 'myPost'>
  confirmation: Pick<Confirmation, 'confirm'>
  retain: (draft: AuthorDraft) => void
  now?: () => number
}) {
  let busy = false

  function record(draft: AuthorDraft, command: Command, post: AuthorDraftPost, issues: readonly ContractIssue[] = [], topics = command.input.topics ?? []) {
    const topicIssues = toDraftTopicIssues(issues, topics)
    draft.post = post
    draft.attempt = undefined
    draft.topicIssues = topicIssues
    draft.scoreIssue = undefined
    draft.retryInput = post.state === 'reviewUnavailable'
      ? { ...command.input, postId: post.postId, expectedRevision: post.revision }
      : undefined
    draft.rejectedInput = post.state === 'rejected' ? command.input : undefined
    draft.rejectedTopics = post.state === 'rejected' && topicIssues.length === issues.length
      ? topicIssues.filter(issue => issue.reason === 'rejected').map(issue => issue.topic)
      : undefined
    return isReviewFailure(post) ? reviewMessage(post.state) : ''
  }

  async function recover(draft: AuthorDraft, attempt: DraftAttempt, token: string): Promise<{ replay: true } | { message: string }> {
    const { command, outcome } = attempt
    const { postId, expectedRevision = 0 } = command.input
    try {
      const { post } = await author.draftStatus(draft.draftId, token)
      if (identity.currentCredential()?.sessionToken !== token || authorAccount(identity) !== draft.owner) {
        return { message: accountMessage }
      }
      if (post?.state === 'takenDown') {
        record(draft, command, post)
        return { message: '帖子已下架。' }
      }
      if (draft.ownerToken && postId && (outcome === 'conflict' || (post && post.revision > expectedRevision + 1))) {
        draft.attempt = undefined
        draft.revisionMessage = !post
          ? '帖子已删除或当前账号无法查看。'
          : post.revision === expectedRevision && isReviewFailure(post)
            ? '暂时无法按原内容重试，请返回「我的发帖」查看。'
            : '帖子状态已变化，请返回「我的发帖」查看。'
        return { message: draft.revisionMessage }
      }
      if (post && (postId === undefined || post.postId === postId) && post.revision > expectedRevision) {
        const { imageIds, topics } = command.input
        const verifyImages = imageIds.length > 0 || (draft.boundImageIds?.length ?? 0) > 0
        const verifyScore = command.input.reuseConfirmedAttachment || command.input.retryUnchanged
          ? draft.confirmedAttachment
          : undefined
        // 新的附件引用只带 `resultId` 与不透明版本，没有可比的读数；能否采用由 Hub 判定，
        // 这里只校验「复用已确认附件」时帖子上的快照是否仍是同一份。
        const needIssues = isReviewFailure(post) && (command.input.retryUnchanged
          || ((topics?.length || imageIds.length) && attempt.issues === undefined))
        if (verifyImages || verifyScore || needIssues) {
          const detail = await author.myPost(post.postId, token)
          if (identity.currentCredential()?.sessionToken !== token || authorAccount(identity) !== draft.owner) {
            return { message: accountMessage }
          }
          if (detail.revision !== post.revision || detail.state !== post.state || !('imageIds' in detail)
            || (verifyImages && (detail.title !== command.input.title || detail.body !== command.input.body
              || detail.category !== command.input.category || detail.imageIds.length !== imageIds.length
              || detail.imageIds.some((id, index) => id !== imageIds[index])))
            || (verifyScore && !matchesAttachment(detail.attachment, verifyScore))) {
            if (draft.ownerToken && postId) {
              draft.attempt = undefined
              draft.revisionMessage = '帖子状态已变化，请返回「我的发帖」查看。'
              return { message: draft.revisionMessage }
            }
            return { message: unknownMessage }
          }
          return { message: record(draft, command, post, 'issues' in detail ? detail.issues : [], detail.topics) }
        }
        return { message: record(draft, command, post, attempt.issues) }
      }
      const unchanged = postId === undefined
        ? post === null
        : post?.postId === postId && post.revision === expectedRevision && isReviewFailure(post)
      if (unchanged && (outcome === 'uncertain' || outcome === 'expired') && command.attempt) {
        if (outcome === 'expired' || now() - command.attempt.startedAtMs >= retryWindowMs) {
          draft.attempt = undefined
          return { message: expiredMessage }
        }
        return { replay: true }
      }
      return { message: unknownMessage }
    }
    catch (error) {
      return { message: `${describeAuthorReadError(error)} 草稿已保留。` }
    }
  }

  async function submit(draft: AuthorDraft): Promise<string> {
    if (busy) {
      return ''
    }
    const prepared = prepareAuthorDraft(draft)
    if ('error' in prepared) {
      return prepared.error
    }
    busy = true
    try {
      const attempt = draft.attempt
      let verifiedToken: string | undefined
      if (draft.owner) {
        const session = await identity.refreshSession()
        if (session.status === 'failed') {
          return '暂时无法核验微信账号。草稿已保留。'
        }
        verifiedToken = identity.currentCredential()?.sessionToken
        if ((draft.ownerToken && verifiedToken !== draft.ownerToken)
          || (verifiedToken && authorAccount(identity) !== draft.owner)) {
          return accountMessage
        }
      }
      if (attempt) {
        if (!verifiedToken) {
          const login = await confirmation.confirm(attempt.command, () => accountMessage)
          return login.status === 'failed' ? login.message : ''
        }
        const recovered = await recover(draft, attempt, verifiedToken)
        if ('message' in recovered) {
          return recovered.message
        }
      }

      const media = draft.images
      const hasImages = !draft.retryInput && !!media?.getSnapshot().images.length
      let command = attempt?.command ?? (hasImages ? undefined : postCommand(prepared.input))
      let writeToken: string | undefined
      function checkAccount(token: string) {
        const owner = authorAccount(identity)
        if (!owner || (draft.owner !== undefined && owner !== draft.owner) || (verifiedToken && verifiedToken !== token)
          || (draft.ownerToken && draft.ownerToken !== token)) {
          return accountMessage
        }
      }
      const result = await confirmation.confirm(command ?? {
        op: 'community.submitPost',
        async prepare(access) {
          const denied = checkAccount(access.credential.sessionToken)
          if (denied) {
            return { message: denied }
          }
          const uploaded = await media!.confirmUpload(access)
          if (uploaded.status === 'ready' && uploaded.imageIds.length > 0) {
            command = postCommand(prepared.input, uploaded.imageIds)
            return command
          }
          if (uploaded.status === 'cancelled') {
            return { message: '' }
          }
          if (uploaded.status === 'auth-required') {
            return { message: `${authFailureMessage({ code: 'AUTH_REQUIRED', retryable: false })}草稿已保留。` }
          }
          return { message: '图片未全部上传。请重试失败的图片，或移除后重新确认。' }
        },
      }, (token) => {
        const denied = checkAccount(token)
        if (denied || !command) {
          return denied || unknownMessage
        }
        writeToken = token
        draft.owner = authorAccount(identity)
        if (command.input.imageIds.length) {
          draft.ownerToken = token
        }
        draft.attempt = { command, outcome: 'uncertain' }
        retain(draft)
      })
      // `writeToken` 只在 authorize 真的把命令发出去之后才有值，因此它已经表达了
      // 「这次点到的是写请求」。`command.attempt` 只在结果未知时由写入器回填，
      // 拿它当写入门槛会把确定的保存挡在外面：记录永不落地，页面停在确认弹层。
      if (!writeToken || !command) {
        return result.status === 'failed' ? result.message : ''
      }
      if (identity.currentCredential()?.sessionToken !== writeToken) {
        return accountMessage
      }
      if (result.status === 'saved') {
        if ((command.input.postId && result.data.postId !== command.input.postId)
          || result.data.revision !== (command.input.expectedRevision ?? 0) + 1) {
          const recovered = await recover(draft, { command, outcome: 'uncertain' }, writeToken)
          return 'message' in recovered ? recovered.message : unknownMessage
        }
        return record(draft, command, result.data)
      }
      if (result.status !== 'failed') {
        return unknownMessage
      }

      const code = result.error?.code
      const issues = result.error?.issues ?? []
      const scoreIssue = command.input.scoreReport && result.error && describePostScoreError(result.error)
      if (scoreIssue) {
        draft.attempt = undefined
        draft.scoreIssue = scoreIssue
        return scoreIssue
      }
      // 随帖测速记录未交付（T36 定的 422 not_implemented）是已确定的拒绝，不是待查结果：
      // 清掉原动作，避免页面停在「确认提交状态」上反复查询；文案由 describeWriteError 给出。
      if (code === 'NOT_IMPLEMENTED') {
        draft.attempt = undefined
        return result.message
      }
      // 配图被 `422 invalid_input` 按零基 `index` 拒绕时，只标记那一张，其余已就绪项保留。
      const orderedImageIds = command.input.imageIds
      const flaggedImages = code === 'BAD_REQUEST'
        ? issues.flatMap(({ field, index }) => field === 'imageIds' && index !== undefined
            ? [orderedImageIds[index]]
            : []).filter((imageId): imageId is string => !!imageId && imageId.length > 0)
        : []
      if (flaggedImages.length) {
        draft.attempt = undefined
        draft.images?.markIssue(flaggedImages)
        return `第 ${issues.find(({ field }) => field === 'imageIds')!.index! + 1} 张图片未通过校验，请移除或更换后重新确认。`
      }
      const reviewFailed = code === 'CONTENT_REJECTED' || code === 'REVIEW_UNAVAILABLE'
      if (reviewFailed || code === 'CONFLICT' || code === 'NOT_FOUND' || code === 'REQUEST_EXPIRED') {
        const outcome = reviewFailed ? 'reviewFailure' : code === 'REQUEST_EXPIRED' ? 'expired' : 'conflict'
        const pending: DraftAttempt = { command, outcome, ...(reviewFailed ? { issues } : {}) }
        if (reviewFailed) {
          draft.topicIssues = toDraftTopicIssues(issues, command.input.topics ?? [])
        }
        draft.attempt = pending
        const recovered = await recover(draft, pending, writeToken)
        if (reviewFailed) {
          return draft.attempt && 'message' in recovered ? `${result.message} ${recovered.message}` : result.message
        }
        return 'message' in recovered ? recovered.message : result.message
      }
      if (command.attempt?.uncertain || attempt) {
        const recovered = await recover(draft, { command, outcome: 'uncertain' }, writeToken)
        return 'message' in recovered ? recovered.message : unknownMessage
      }
      draft.attempt = undefined
      draft.topicIssues = toDraftTopicIssues(issues, command.input.topics ?? [])
      return result.message
    }
    finally {
      retain(draft)
      busy = false
    }
  }

  return { submit }
}
