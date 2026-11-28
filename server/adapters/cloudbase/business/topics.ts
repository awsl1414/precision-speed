import type { CloudFailureV1, CloudIssueV1 } from '../../../../shared/cloud/index.ts'
import type { TopicDataByOperation, TopicInputByOperation, TopicOperation } from '../../../../shared/cloud/topics.ts'
import type { createCommunityTopicService } from '../../../modules/community-topics/index.ts'
import type { IdentityPort, TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { WireRequest } from './request.ts'
import { CommunityError } from '../../../modules/community/contracts.ts'

type TopicWireRequest = WireRequest & { op: TopicOperation }
export type TopicPort = ReturnType<typeof createCommunityTopicService>
type TopicResult = { ok: true, data: TopicDataByOperation[TopicOperation] } | { ok: false, error: CloudFailureV1['error'] }

const inputKeys: { [Op in TopicOperation]: readonly (keyof TopicInputByOperation[Op])[] } = {
  'community.topicSearch': ['query', 'limit'],
  'community.topicPosts': ['topicId', 'cursor', 'limit'],
}
const issueFields = new Set(['input', 'query', 'topicId', 'topics', 'cursor', 'limit'])
const issueReasons = new Set(['invalid', 'required', 'characters', 'length', 'rejected', 'unavailable'])

export function mapTopicCommunityError(error: CommunityError): CloudFailureV1['error'] {
  const issues: CloudIssueV1[] = []
  for (const issue of error.issues ?? []) {
    const { field, reason } = issue
    if (issueFields.has(field) && issueReasons.has(reason)) {
      const index = 'index' in issue ? issue.index : undefined
      issues.push({ field, reason, ...(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? { index } : {}) })
    }
  }
  return { code: error.code, retryable: error.retryable, ...(issues.length ? { issues } : {}) }
}

function badRequest(field: string, reason: string): TopicResult {
  return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field, reason }] } }
}

export function isTopicRequest(request: WireRequest): request is TopicWireRequest {
  return Object.hasOwn(inputKeys, request.op)
}

export async function handleTopicRequest(
  { op, input, mutation, sessionToken }: TopicWireRequest,
  context: TrustedIdentityContext,
  identity: Pick<IdentityPort, 'authenticate'>,
  topics?: TopicPort,
): Promise<TopicResult> {
  if (!topics) {
    return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } }
  }
  if (mutation !== undefined) {
    return badRequest('mutation', 'unexpected_mutation')
  }
  const allowed: readonly string[] = inputKeys[op]
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) {
    return badRequest('input', 'unknown_field')
  }

  try {
    if (op === 'community.topicSearch') {
      return { ok: true, data: await topics.topicSearch(input) }
    }
    const session = context.openId && sessionToken ? await identity.authenticate(context, sessionToken) : undefined
    const actor = session?.ok ? { userId: session.data.userId, nickname: session.data.nickname } : undefined
    return { ok: true, data: await topics.topicPosts(input, actor) }
  }
  catch (error) {
    return {
      ok: false,
      error: error instanceof CommunityError ? mapTopicCommunityError(error) : { code: 'UNAVAILABLE', retryable: true },
    }
  }
}
