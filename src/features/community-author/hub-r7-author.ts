import type { ActionHeaders, createHubR7Community } from '../community/hub-r7-client.ts'
import type { AuthorDetail, Category } from '../community/hub-r7-contract.ts'
import { record } from '../community/hub-r7-contract.ts'
import { fail } from '../community/hub-r7-response.ts'

export interface AuthorEdit { readonly category?: Category, readonly title?: string, readonly body?: string }
type Community = ReturnType<typeof createHubR7Community>

export function prepareAuthorRetry(client: Community, detail: AuthorDetail, action: ActionHeaders) {
  if (!client.isCurrentAuthorDetail(detail)) {
    return fail('SESSION_CHANGED')
  }
  if (detail.state !== 'reviewUnavailable') {
    return fail('BAD_REQUEST')
  }
  return client.prepareRevision(detail.postId, { mode: 'retryUnchanged', expectedRevision: detail.revision }, action, detail.revisionDraft?.draftId)
}

export function prepareAuthorRevision(client: Community, detail: AuthorDetail, edit: AuthorEdit, action: ActionHeaders) {
  if (!client.isCurrentAuthorDetail(detail)) {
    return fail('SESSION_CHANGED')
  }
  if (detail.state !== 'rejected' || !record(edit) || !Object.keys(edit).every(key => key === 'category' || key === 'title' || key === 'body')) {
    return fail('BAD_REQUEST')
  }
  return client.prepareRevision(detail.postId, { ...edit, mode: 'revise', expectedRevision: detail.revision }, action, detail.revisionDraft?.draftId)
}

export function prepareAuthorRemoval(client: Community, detail: AuthorDetail, action: ActionHeaders) {
  if (!client.isCurrentAuthorDetail(detail)) {
    return fail('SESSION_CHANGED')
  }
  return client.prepareDeletePost(detail.postId, {
    expectedRevision: detail.revision,
    ...(detail.state === 'rejected' || detail.state === 'reviewUnavailable' ? { unpublishedOnly: true } : {}),
  }, action)
}
