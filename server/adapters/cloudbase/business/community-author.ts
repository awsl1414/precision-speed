import type { CommunityAuthorDataByOperation, CommunityAuthorInputByOperation, CommunityAuthorOperation } from '../../../../shared/cloud/community-author.ts'
import type { CloudFailureV1 } from '../../../../shared/cloud/index.ts'
import type { createCommunityAuthorService } from '../../../modules/community-author/index.ts'
import type { IdentityPort, TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { WireRequest } from './request.ts'
import { CommunityError } from '../../../modules/community/contracts.ts'

export type CommunityAuthorPort = ReturnType<typeof createCommunityAuthorService>

type AuthorWireRequest = WireRequest & { op: CommunityAuthorOperation }
type Result = { ok: true, data: CommunityAuthorDataByOperation[CommunityAuthorOperation] } | { ok: false, error: CloudFailureV1['error'] }

const routes = {
  'community.mine': { method: 'mine', inputKeys: ['cursor', 'limit'] },
  'community.myPost': { method: 'myPost', inputKeys: ['postId'] },
  'community.draftStatus': { method: 'draftStatus', inputKeys: ['draftId'] },
} satisfies {
  [Op in CommunityAuthorOperation]: {
    method: Op extends `community.${infer Method extends keyof CommunityAuthorPort}` ? Method : never
    inputKeys: readonly (keyof CommunityAuthorInputByOperation[Op])[]
  }
}

export function isCommunityAuthorRequest(request: WireRequest): request is AuthorWireRequest {
  return Object.hasOwn(routes, request.op)
}

export async function handleCommunityAuthorRequest(
  { op, input, sessionToken, mutation }: AuthorWireRequest,
  context: TrustedIdentityContext,
  identity: IdentityPort,
  service?: CommunityAuthorPort,
): Promise<Result> {
  const session = context.openId && sessionToken ? await identity.authenticate(context, sessionToken) : undefined
  if (!session?.ok) {
    return { ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } }
  }

  const { method, inputKeys } = routes[op]
  const allowed: readonly string[] = inputKeys
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) {
    return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'input', reason: 'unknown_field' }] } }
  }
  if (mutation !== undefined) {
    return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason: 'unexpected_mutation' }] } }
  }
  if (!service) {
    return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } }
  }

  try {
    return { ok: true, data: await service[method](input, { userId: session.data.userId }) }
  }
  catch (error) {
    if (!(error instanceof CommunityError)) {
      throw error
    }
    const { code, retryable, issues } = error
    return { ok: false, error: { code, retryable, ...(issues?.length ? { issues: [...issues] } : {}) } }
  }
}
