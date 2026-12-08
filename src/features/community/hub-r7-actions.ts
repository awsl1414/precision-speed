import type { Category, PublishedSubmission, TopicChoice } from './hub-r7-contract.ts'
import type { CommunityRequestBody } from './hub-r7-session.ts'
import type { ScoreReport } from './score-report.ts'
import { arrayOf, category, id, pathSegment, positive, publishedSubmission, removed, replyReceipt, shape, text, topicChoices } from './hub-r7-contract.ts'
import { isScoreReport } from './score-report.ts'

/**
 * 发帖附带内容：话题、图片与测速记录。
 *
 * 图片已由 Hub 受理；测速记录按契约第 6 节是 `{resultId, expectedRevision}`——引用一条本人
 * 私存成绩，而不是重传一份测速报告。旧云信封里的 `v/roundId/nodeId/methodId/networkType`
 * 不再发出，它们属于旧报告模型，Hub 只认私存 ID 与不透明版本。
 */
export interface PostAttachments {
  readonly topics?: readonly TopicChoice[]
  readonly imageIds?: readonly string[]
  readonly scoreReport?: ScoreReport
}

export interface FirstPost extends PostAttachments {
  readonly draftId: string
  readonly category: Category
  readonly title: string
  readonly body: string
}
export type RevisionPost = { readonly mode: 'retryUnchanged', readonly expectedRevision: number }
  | (PostAttachments & { readonly mode: 'revise', readonly expectedRevision: number, readonly category?: Category, readonly title?: string, readonly body?: string })
export interface DeletePost {
  readonly expectedRevision: number
  readonly unpublishedOnly?: true
}

export interface WriteSpec<T> {
  readonly family: 'submit' | 'reply' | 'deletePost' | 'deleteReply'
  readonly method: 'POST' | 'DELETE'
  readonly path: string
  /** 无正文 DELETE 的前置条件头（`X-Expected-Revision`）；POST 不用它。 */
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: CommunityRequestBody
  readonly statuses: readonly number[]
  readonly guard: (value: unknown) => value is T
  readonly targets: {
    readonly draftId?: string
    readonly postId?: string
    readonly replyId?: string
  }
}

const scoreReport = isScoreReport
const attachments = {
  topics: topicChoices(5),
  imageIds: (value: unknown): value is readonly string[] => arrayOf(id)(value) && value.length <= 9 && new Set(value).size === value.length,
  scoreReport,
}
const firstPost = shape<FirstPost>({ draftId: id, category, title: text, body: text }, attachments)
const expectedRevision = positive
const retry = shape<Extract<RevisionPost, { mode: 'retryUnchanged' }>>({
  mode: (value): value is 'retryUnchanged' => value === 'retryUnchanged',
  expectedRevision,
})
const revise = shape<Extract<RevisionPost, { mode: 'revise' }>>({
  mode: (value): value is 'revise' => value === 'revise',
  expectedRevision,
}, { category, title: text, body: text, ...attachments })
const removePost = shape<DeletePost>({ expectedRevision }, { unpublishedOnly: (value): value is true => value === true })
const replyBody = shape({ body: text })

/** 只发送实际存在的内容；空话题、空图片集不发，缺省即“没有”。 */
function attachmentBody(input: PostAttachments): CommunityRequestBody {
  const body: Record<string, CommunityRequestBody[string]> = {}
  if (input.topics?.length) {
    body.topics = input.topics.map(choice => ({ ...choice }))
  }
  if (input.imageIds?.length) {
    body.imageIds = [...input.imageIds]
  }
  if (input.scoreReport) {
    body.scoreReport = { ...input.scoreReport }
  }
  return body
}

export function firstPostSpec(input: FirstPost): WriteSpec<PublishedSubmission> | undefined {
  if (firstPost(input) && pathSegment(input.draftId)) {
    const { draftId, category, title, body } = input
    return {
      family: 'submit',
      method: 'POST',
      path: '/posts',
      body: { draftId, category, title, body, ...attachmentBody(input) },
      statuses: [201, 200],
      guard: (value): value is PublishedSubmission => publishedSubmission(value) && value.revision === 1,
      targets: { draftId },
    }
  }
}

export function revisionPostSpec(postId: string, input: RevisionPost, originalDraftId?: string): WriteSpec<PublishedSubmission> | undefined {
  const target = pathSegment(postId)
  if (!target || (originalDraftId !== undefined && !pathSegment(originalDraftId))
    || !(retry(input) || (revise(input) && (input.title !== undefined || input.body !== undefined || input.category !== undefined)))) {
    return
  }
  const { mode, expectedRevision } = input
  if (expectedRevision === Number.MAX_SAFE_INTEGER) {
    return
  }
  const body: Record<string, CommunityRequestBody[string]> = { mode, expectedRevision }
  if (mode === 'revise') {
    if (input.title !== undefined) {
      body.title = input.title
    }
    if (input.body !== undefined) {
      body.body = input.body
    }
    if (input.category !== undefined) {
      body.category = input.category
    }
    Object.assign(body, attachmentBody(input))
  }
  return {
    family: 'submit',
    method: 'POST',
    path: `/posts/${target}/revisions`,
    body,
    statuses: [201, 200],
    guard: (value): value is PublishedSubmission => publishedSubmission(value) && value.postId === postId && value.revision === expectedRevision + 1,
    targets: { postId, ...(originalDraftId !== undefined && { draftId: originalDraftId }) },
  }
}

export function replySpec(postId: string, input: { readonly body: string }): WriteSpec<ReturnTypeOfGuard<typeof replyReceipt>> | undefined {
  const target = pathSegment(postId)
  if (target && replyBody(input)) {
    return {
      family: 'reply',
      method: 'POST',
      path: `/posts/${target}/replies`,
      body: { body: input.body },
      statuses: [201, 200],
      guard: replyReceipt,
      targets: { postId },
    }
  }
}

type ReturnTypeOfGuard<T> = T extends (value: unknown) => value is infer R ? R : never

export function deletePostSpec(postId: string, input: DeletePost): WriteSpec<ReturnTypeOfGuard<typeof removed>> | undefined {
  const target = pathSegment(postId)
  if (target && removePost(input)) {
    return {
      family: 'deletePost',
      method: 'DELETE',
      path: `/posts/${target}`,
      // 版本前置条件放请求头；设计文件的无正文 DELETE 不再接受 `?expectedRevision=`。
      headers: { 'X-Expected-Revision': String(input.expectedRevision) },
      statuses: [200],
      guard: removed,
      targets: { postId },
    }
  }
}

export function deleteReplySpec(replyId: string, parentPostId?: string): WriteSpec<ReturnTypeOfGuard<typeof removed>> | undefined {
  const target = pathSegment(replyId)
  if (target && (parentPostId === undefined || pathSegment(parentPostId))) {
    return { family: 'deleteReply', method: 'DELETE', path: `/replies/${target}`, statuses: [200], guard: removed, targets: { replyId, ...(parentPostId !== undefined && { postId: parentPostId }) } }
  }
}
