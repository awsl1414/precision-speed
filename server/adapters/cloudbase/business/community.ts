import type {
  CommunityDataByOperation,
  CommunityInputByOperation,
  CommunityMutationOperation,
  CommunityOperation,
} from '../../../../shared/cloud/community.ts'
import type { CloudFailureV1, CloudMutationV1, CloudPageV1 } from '../../../../shared/cloud/index.ts'
import type { CommunityActor } from '../../../modules/community/contracts.ts'
import type { IdentityPort, TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { WireRequest } from './request.ts'
import { scoreAttachment } from '../../../modules/community-author/index.ts'
import { isMediaId, isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { CommunityError } from '../../../modules/community/contracts.ts'
import { mapTopicCommunityError } from './topics.ts'

export type CommunityPort = {
  [Op in CommunityOperation as Op extends `community.${infer Method}` ? Method : never]:
  Op extends CommunityMutationOperation
    ? (input: unknown, actor: CommunityActor, mutation: CloudMutationV1) => Promise<CommunityDataByOperation[Op]>
    : (input: unknown, actor?: CommunityActor) => Promise<CommunityDataByOperation[Op]>
}

type CommunityRead<Data> = (port: CommunityPort, input: unknown, actor?: CommunityActor) => Promise<Data>
type CommunityWrite<Data> = (port: CommunityPort, input: unknown, actor: CommunityActor, mutation: CloudMutationV1) => Promise<Data>

type CommunityRoutes = {
  [Op in CommunityOperation]: { inputKeys: readonly (keyof CommunityInputByOperation[Op])[] }
    & (Op extends CommunityMutationOperation
      ? { write: CommunityWrite<CommunityDataByOperation[Op]> }
      : { read: CommunityRead<CommunityDataByOperation[Op]> })
}

type CommunityWireRequest = WireRequest & { op: CommunityOperation }
type CommunityResult = { ok: true, data: CommunityDataByOperation[CommunityOperation] } | { ok: false, error: CloudFailureV1['error'] }
type PostSummary = CommunityDataByOperation['community.list']['items'][number]
type Reply = CommunityDataByOperation['community.replies']['items'][number]

function projectPostSummary({ postId, category, title, excerpt, nickname, publishedAtMs, replyCount, topics, moreTopics, imageCount, coverImageId, mine }: PostSummary): PostSummary {
  return {
    postId,
    category,
    title,
    excerpt,
    nickname,
    publishedAtMs,
    replyCount,
    topics: topics.map(({ topicId, name }) => ({ topicId, name })),
    moreTopics,
    imageCount,
    ...(imageCount > 0 && isMediaId(coverImageId) ? { coverImageId } : {}),
    ...(mine === true ? { mine } : {}),
  }
}

function projectReply({ replyId, nickname, body, publishedAtMs, mine }: Reply): Reply {
  return { replyId, nickname, body, publishedAtMs, ...(mine === true ? { mine } : {}) }
}

function projectPage<Item>({ items, nextCursor, asOfMs }: CloudPageV1<Item>, project: (item: Item) => Item): CloudPageV1<Item> {
  return { items: items.map(project), nextCursor, asOfMs }
}

const routes: CommunityRoutes = {
  'community.list': {
    inputKeys: ['category', 'cursor', 'limit'],
    read: async (port, input, actor) => projectPage(await port.list(input, actor), projectPostSummary),
  },
  'community.post': {
    inputKeys: ['postId'],
    async read(port, input, actor) {
      const post = await port.post(input, actor)
      const imageIds = isMediaImageIdList(post.imageIds) ? post.imageIds : []
      const attachment = scoreAttachment(post.attachment)
      return { ...projectPostSummary(post), body: post.body, imageIds, revision: post.revision, ...(attachment ? { attachment } : {}) }
    },
  },
  'community.replies': {
    inputKeys: ['postId', 'cursor', 'limit'],
    read: async (port, input, actor) => projectPage(await port.replies(input, actor), projectReply),
  },
  'community.submitPost': {
    inputKeys: ['draftId', 'postId', 'expectedRevision', 'category', 'title', 'body', 'imageIds', 'topics', 'scoreReport', 'reuseConfirmedAttachment', 'retryUnchanged'],
    async write(port, input, actor, mutation) {
      const { postId, revision, state, submittedAtMs, publishedAtMs } = await port.submitPost(input, actor, mutation)
      return state === 'published' ? { postId, revision, state, submittedAtMs, publishedAtMs } : { postId, revision, state, submittedAtMs }
    },
  },
  'community.createReply': {
    inputKeys: ['postId', 'body'],
    async write(port, input, actor, mutation) {
      const { reply, replyCount } = await port.createReply(input, actor, mutation)
      return { reply: projectReply(reply), replyCount }
    },
  },
  'community.deletePost': {
    inputKeys: ['postId', 'expectedRevision', 'unpublishedOnly'],
    async write(port, input, actor, mutation) {
      const { removed } = await port.deletePost(input, actor, mutation)
      return { removed }
    },
  },
  'community.deleteReply': {
    inputKeys: ['replyId'],
    async write(port, input, actor, mutation) {
      const { removed } = await port.deleteReply(input, actor, mutation)
      return { removed }
    },
  },
}

const communityErrorCodes = new Set<CommunityError['code']>([
  'BAD_REQUEST',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'CONFLICT',
  'REQUEST_EXPIRED',
  'CURSOR_INVALID',
  'CONTENT_REJECTED',
  'REVIEW_UNAVAILABLE',
  'INVALID_SCORE',
  'MEDIA_INVALID',
  'UPLOAD_EXPIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
])
const issueFields = new Set([
  'input',
  'category',
  'cursor',
  'limit',
  'postId',
  'draftId',
  'expectedRevision',
  'title',
  'body',
  'imageIds',
  'topics',
  'scoreReport',
  'replyId',
  'mutation.requestId',
  'mutation.startedAtMs',
])
const issueReasons = new Set(['invalid', 'unknown', 'length', 'unsupported', 'rejected', 'unavailable'])
const imageIssueReasons = new Set(['image-not-available', 'image-expired', 'damaged', 'animated', 'invalid-mime', 'invalid-size', 'decode-limit'])
const scoreIssueFields = new Set(['scoreReport', 'scoreReport.v', 'scoreReport.roundId', 'scoreReport.finishedAtMs', 'scoreReport.downloadBps', 'scoreReport.uploadBps', 'scoreReport.latencyMs', 'scoreReport.networkType', 'scoreReport.deviceModel'])
const scoreIssueReasons = new Set(['invalid_fields', 'unsupported_version', 'invalid_round_id', 'invalid_combination', 'invalid_finished_at', 'invalid_rate', 'invalid_latency', 'invalid_network_type', 'invalid_device_model', 'unregistered_combination', 'incompatible_network_type', 'rate_above_limit', 'unregistered_device_model', 'round_conflict'])

function badRequest(field: string, reason: string): CommunityResult {
  return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field, reason }] } }
}

export function isCommunityRequest(request: WireRequest): request is CommunityWireRequest {
  return Object.hasOwn(routes, request.op)
}

export async function handleCommunityRequest(
  { op, input, sessionToken, mutation }: CommunityWireRequest,
  context: TrustedIdentityContext,
  identity: IdentityPort,
  community?: CommunityPort,
): Promise<CommunityResult> {
  if (!community) {
    return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } }
  }

  const route = routes[op]
  const session = context.openId && sessionToken ? await identity.authenticate(context, sessionToken) : undefined
  const actor = session?.ok ? { userId: session.data.userId, nickname: session.data.nickname } : undefined
  const inputKeys: readonly string[] = route.inputKeys
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !inputKeys.includes(key))) {
    return badRequest('input', 'unknown_field')
  }

  try {
    if ('read' in route) {
      if (mutation) {
        return badRequest('mutation', 'unexpected_mutation')
      }
      return { ok: true, data: await route.read(community, input, actor) }
    }
    if (!actor) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } }
    }
    if (!mutation) {
      return badRequest('mutation', 'required')
    }
    return { ok: true, data: await route.write(community, input, actor, mutation) }
  }
  catch (error) {
    if (!(error instanceof CommunityError) || !communityErrorCodes.has(error.code)) {
      throw error
    }
    const { code, retryable } = error
    const topicIssues = mapTopicCommunityError(error).issues?.filter(({ field }) => field === 'topics')
    const issues = [
      ...(error.issues ?? [])
        .filter(({ field, reason }) => (
          (issueFields.has(field) && issueReasons.has(reason) && (field !== 'topics' || reason === 'unsupported'))
          || (field === 'imageIds' && imageIssueReasons.has(reason))
          || (scoreIssueFields.has(field) && scoreIssueReasons.has(reason))
        ))
        .map(({ field, reason, index }) => ({
          field,
          reason,
          ...(field === 'imageIds' && index !== undefined && Number.isSafeInteger(index) && index >= 0 ? { index } : {}),
        })),
      ...(topicIssues ?? []),
    ]
    return { ok: false, error: { code, retryable, ...(issues?.length ? { issues } : {}) } }
  }
}
