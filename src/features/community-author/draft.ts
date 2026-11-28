import type { AuthorDraftPost, AuthorPostDetail, AuthorScoreAttachment } from '../../../shared/cloud/community-author.ts'
import type { CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { DraftTopic, DraftTopics, TopicSubmission } from '../community-hashtags/draft-topics.ts'
import type { CommunityMediaDraft } from '../community-media/index.ts'
import type { TextPostDraft } from '../community/text-draft.ts'
import type { createCommunityWriter, PostSubmissionInput } from '../community/write.ts'
import type { createIdentityClient } from '../identity/index.ts'
import type { createCommunityAuthorClient } from './client.ts'
import type { DraftScoreAttachment } from './score-attachment.ts'
import { toTopicSubmissions } from '../community-hashtags/draft-topics.ts'
import { validatePostDraft } from '../community/text-draft.ts'
import { communityCommand, describePostScoreError, newCommunityId } from '../community/write.ts'
import { describeAuthorReadError } from './client.ts'
import { authorStateLabels, isReviewFailure } from './contracts.ts'

type Input = PostSubmissionInput
type Command = ReturnType<typeof communityCommand<'community.submitPost'>>

interface DraftAttempt {
  command: Command
  outcome: 'uncertain' | 'reviewFailure' | 'conflict' | 'expired'
  issues?: readonly CloudIssueV1[]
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
  scoreAttachment?: DraftScoreAttachment
  scoreIssue?: string
  owner?: string
  post?: AuthorDraftPost
  attempt?: DraftAttempt
  rejectedInput?: Input
  rejectedTopics?: readonly TopicSubmission[]
}

function matchesTopic(topic: DraftTopic, submitted: TopicSubmission): boolean {
  return 'topicId' in submitted ? topic.topicId === submitted.topicId : topic.topicId === undefined && topic.displayName === submitted.name
}

function toDraftTopicIssues(issues: readonly CloudIssueV1[], topics: readonly TopicSubmission[]): DraftTopicIssue[] {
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

type Identity = ReturnType<typeof createIdentityClient>
type Confirmation = ReturnType<ReturnType<typeof createCommunityWriter>>

const accountMessage = '请使用最初提交此草稿的微信账号。草稿已保留。'
const unknownMessage = '暂时无法确认提交结果。草稿已保留，请再次确认以查询状态。'
const expiredMessage = '原请求已过期，已查询草稿状态。请返回草稿并重新确认。'
const retryWindowMs = 7 * 24 * 60 * 60 * 1000

export function createAuthorDraft(draftId = newCommunityId(), createImages?: (draftId: string) => CommunityMediaDraft): AuthorDraft {
  return { draftId, text: { category: '', title: '', body: '' }, ...(createImages ? { images: createImages(draftId) } : {}) }
}

export function authorAccount(identity: Identity): string | undefined {
  const session = identity.currentSession()
  return session.status === 'valid' ? session.identity.nickname : undefined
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
    takeSpeedDraft(owner: string | undefined) {
      if (speedDraft && (speedDraft.owner === undefined || speedDraft.owner === owner)) {
        const draft = speedDraft
        speedDraft = undefined
        return draft
      }
    },
    retain(draft: AuthorDraft) {
      if (draft.attempt || isReviewFailure(draft.post)) {
        drafts.set(draft.draftId, draft)
      }
      else {
        drafts.delete(draft.draftId)
      }
    },
    unresolved(owner: string | undefined) {
      return owner ? Array.from(drafts.values()).reverse().find(draft => draft.owner === owner && draft.attempt) : undefined
    },
    forPost(owner: string | undefined, postId: string, revision: number) {
      return owner
        ? Array.from(drafts.values()).find(draft =>
            draft.owner === owner && draft.post?.postId === postId && draft.post.revision === revision && isReviewFailure(draft.post))
        : undefined
    },
  }
}

export function canContinueTextPost(detail: AuthorPostDetail): boolean {
  return (detail.state === 'rejected' || detail.state === 'reviewUnavailable')
    && detail.imageIds.length === 0 && !detail.attachment
}

export function prepareAuthorDraft(draft: AuthorDraft): { input: Input } | { error: string } {
  if (draft.attempt) {
    return { input: draft.attempt.command.input }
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
  if (post?.state === 'rejected' && rejectedInput?.title === input.title && rejectedInput.body === input.body) {
    const rejectedTopicChanged = draft.rejectedTopics?.some(topic => !draft.topics?.some(selected => matchesTopic(selected, topic)))
    if (!rejectedTopicChanged) {
      return { error: '请先修改未通过审核的内容。' }
    }
  }
  return { input: post ? { ...input, postId: post.postId, expectedRevision: post.revision } : input }
}

function postCommand(input: Input, imageIds = input.imageIds): Command {
  return communityCommand('community.submitPost', Object.freeze({
    ...input,
    topics: Object.freeze((input.topics ?? []).map(topic => Object.freeze({ ...topic }))),
    imageIds: Object.freeze([...imageIds]),
  }))
}

function matchesAttachment(attachment: AuthorScoreAttachment | undefined, report: NonNullable<Input['scoreReport']>): boolean {
  return !!attachment && attachment.downloadBps === report.downloadBps && attachment.uploadBps === report.uploadBps
    && attachment.latencyMs === report.latencyMs && attachment.networkType === report.networkType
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
  author: Pick<ReturnType<typeof createCommunityAuthorClient>, 'draftStatus' | 'myPost'>
  confirmation: Pick<Confirmation, 'confirm'>
  retain: (draft: AuthorDraft) => void
  now?: () => number
}) {
  let busy = false

  function record(draft: AuthorDraft, command: Command, post: AuthorDraftPost, issues: readonly CloudIssueV1[] = [], topics = command.input.topics ?? []) {
    const topicIssues = toDraftTopicIssues(issues, topics)
    draft.post = post
    draft.attempt = undefined
    draft.topicIssues = topicIssues
    draft.scoreIssue = undefined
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
      if (post && (postId === undefined || post.postId === postId) && post.revision > expectedRevision) {
        const { scoreReport, imageIds, topics } = command.input
        const verifyPublishedImages = post.state === 'published' && imageIds.length > 0
        const verifyAttachment = (post.state === 'published' || post.state === 'pending') && scoreReport
        const needIssues = isReviewFailure(post) && (topics?.length || imageIds.length) && attempt.issues === undefined
        if (verifyPublishedImages || verifyAttachment || needIssues) {
          const detail = await author.myPost(post.postId, token)
          if (identity.currentCredential()?.sessionToken !== token || authorAccount(identity) !== draft.owner) {
            return { message: accountMessage }
          }
          if (detail.revision !== post.revision || detail.state !== post.state || !('imageIds' in detail)
            || (verifyPublishedImages && (detail.imageIds.length !== imageIds.length
              || detail.imageIds.some((id, index) => id !== imageIds[index])))
            || (verifyAttachment && !matchesAttachment(detail.attachment, verifyAttachment))) {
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
        if (outcome === 'expired' || now() - command.attempt.mutation.startedAtMs >= retryWindowMs) {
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
        if (verifiedToken && authorAccount(identity) !== draft.owner) {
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
      const hasImages = !!media?.getSnapshot().images.length
      let command = attempt?.command ?? (hasImages ? undefined : postCommand(prepared.input))
      let writeToken: string | undefined
      function checkAccount(token: string) {
        const owner = authorAccount(identity)
        if (!owner || (draft.owner !== undefined && owner !== draft.owner) || (verifiedToken && verifiedToken !== token)) {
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
            return { message: '登录已失效，草稿已保留。请再次确认并重新登录。' }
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
        draft.attempt = { command, outcome: 'uncertain' }
        retain(draft)
      })
      if (!writeToken || !command?.attempt) {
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
      if (command.input.imageIds.length && code === 'BAD_REQUEST'
        && issues.some(issue => issue.field === 'imageIds' && issue.reason === 'unsupported')) {
        draft.attempt = undefined
        return result.message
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
      if (command.attempt.uncertain || attempt) {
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
