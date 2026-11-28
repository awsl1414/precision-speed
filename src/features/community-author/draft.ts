import type { AuthorDraftPost, AuthorPostDetail } from '../../../shared/cloud/community-author.ts'
import type { CommunityInputByOperation } from '../../../shared/cloud/community.ts'
import type { TextPostDraft } from '../community/text-draft.ts'
import type { createCommunityWriter } from '../community/write.ts'
import type { createIdentityClient } from '../identity/index.ts'
import type { createCommunityAuthorClient } from './client.ts'
import { validatePostDraft } from '../community/text-draft.ts'
import { communityCommand, newCommunityId } from '../community/write.ts'
import { describeAuthorReadError } from './client.ts'
import { authorStateLabels, isReviewFailure } from './contracts.ts'

type Input = CommunityInputByOperation['community.submitPost']
type Command = ReturnType<typeof communityCommand<'community.submitPost'>>

interface DraftAttempt {
  command: Command
  outcome: 'uncertain' | 'reviewFailure' | 'conflict' | 'expired'
}

export interface AuthorDraft {
  readonly draftId: string
  readonly text: TextPostDraft
  owner?: string
  post?: AuthorDraftPost
  attempt?: DraftAttempt
  rejectedInput?: Input
}

type Identity = ReturnType<typeof createIdentityClient>
type Confirmation = ReturnType<ReturnType<typeof createCommunityWriter>>

const accountMessage = '请使用最初提交此草稿的微信账号。草稿已保留。'
const unknownMessage = '暂时无法确认提交结果。草稿已保留，请再次确认以查询状态。'
const expiredMessage = '原请求已过期，已查询草稿状态。请返回草稿并重新确认。'
const retryWindowMs = 7 * 24 * 60 * 60 * 1000

export function createAuthorDraft(draftId = newCommunityId()): AuthorDraft {
  return { draftId, text: { category: '', title: '', body: '' } }
}

export function authorAccount(identity: Identity): string | undefined {
  const session = identity.currentSession()
  return session.status === 'valid' ? session.identity.nickname : undefined
}

export function createAuthorDrafts() {
  const drafts = new Map<string, AuthorDraft>()
  return {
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
    && detail.imageIds.length === 0 && detail.topics.length === 0 && !detail.attachment
}

export function prepareAuthorDraft(draft: AuthorDraft): { input: Input } | { error: string } {
  if (draft.attempt) {
    return { input: draft.attempt.command.input }
  }
  const validation = validatePostDraft(draft.draftId, draft.text)
  if ('error' in validation) {
    return validation
  }
  const { input } = validation
  const { post, rejectedInput } = draft
  if (post && !isReviewFailure(post)) {
    return { error: `帖子${authorStateLabels[post.state]}。` }
  }
  if (post?.state === 'rejected' && rejectedInput?.title === input.title && rejectedInput.body === input.body) {
    return { error: '请先修改未通过审核的内容。' }
  }
  return { input: post ? { ...input, postId: post.postId, expectedRevision: post.revision } : input }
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
  author: Pick<ReturnType<typeof createCommunityAuthorClient>, 'draftStatus'>
  confirmation: Pick<Confirmation, 'confirm'>
  retain: (draft: AuthorDraft) => void
  now?: () => number
}) {
  let busy = false

  function record(draft: AuthorDraft, command: Command, post: AuthorDraftPost) {
    draft.post = post
    draft.attempt = undefined
    draft.rejectedInput = post.state === 'rejected' ? command.input : undefined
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
        return { message: record(draft, command, post) }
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

      const command = attempt?.command ?? communityCommand('community.submitPost', prepared.input)
      let writeToken: string | undefined
      const result = await confirmation.confirm(command, (token) => {
        const owner = authorAccount(identity)
        if (!owner || (draft.owner !== undefined && owner !== draft.owner) || (verifiedToken && verifiedToken !== token)) {
          return accountMessage
        }
        writeToken = token
        draft.owner = owner
        draft.attempt = { command, outcome: 'uncertain' }
        retain(draft)
      })
      if (!writeToken || !command.attempt) {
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
      const reviewFailed = code === 'CONTENT_REJECTED' || code === 'REVIEW_UNAVAILABLE'
      if (reviewFailed || code === 'CONFLICT' || code === 'NOT_FOUND' || code === 'REQUEST_EXPIRED') {
        const pending: DraftAttempt = { command, outcome: reviewFailed ? 'reviewFailure' : code === 'REQUEST_EXPIRED' ? 'expired' : 'conflict' }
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
      return result.message
    }
    finally {
      retain(draft)
      busy = false
    }
  }

  return { submit }
}
