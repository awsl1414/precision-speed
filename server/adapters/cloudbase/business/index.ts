import type { CommunityAuthorDataByOperation, CommunityAuthorRequestV1, CommunityAuthorResponseV1 } from '../../../../shared/cloud/community-author.ts'
import type { CommunityDataByOperation, CommunityRequestV1, CommunityResponseV1 } from '../../../../shared/cloud/community.ts'
import type { CloudErrorCode, CloudFailureV1, CloudIssueV1, CloudRequestV1, CloudResponseV1, IdentityDataByOperation, IdentityOperation, IdentityRequestV1, IdentityResponseV1 } from '../../../../shared/cloud/index.ts'
import type { CommunityMediaDataByOperation, CommunityMediaRequestV1, CommunityMediaResponseV1 } from '../../../../shared/cloud/media.ts'
import type { ModerationDataByOperation, ModerationRequestV1, ModerationResponseV1 } from '../../../../shared/cloud/moderation.ts'
import type { TopicDataByOperation, TopicRequestV1, TopicResponseV1 } from '../../../../shared/cloud/topics.ts'
import type { IdentityPort, IdentityResult, TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { RankingService } from '../../../modules/ranking/index.ts'
import type { CommunityAuthorPort } from './community-author.ts'
import type { CommunityPort } from './community.ts'
import type { MediaPort } from './media.ts'
import type { ModerationPort } from './moderation.ts'
import type { RankingRouteData, RankingRouteDataByOperation, RankingRouteOperation } from './ranking.ts'
import type { TopicPort } from './topics.ts'
import { randomUUID } from 'node:crypto'
import { handleCommunityAuthorRequest, isCommunityAuthorRequest } from './community-author.ts'
import { handleCommunityRequest, isCommunityRequest } from './community.ts'
import { handleMediaRequest, isMediaRequest } from './media.ts'
import { handleModerationRequest, isModerationRequest } from './moderation.ts'
import { handleRankingRequest, isRankingRequest } from './ranking.ts'
import { parseWechatRequest } from './request.ts'
import { handleTopicRequest, isTopicRequest } from './topics.ts'

export type { CommunityPort } from './community.ts'

export interface BusinessHandlerOptions {
  appId: string
  environmentId: string
  allowDevTools?: boolean
  readWechatContext: () => unknown
  identity: IdentityPort
  community?: CommunityPort
  communityForRequest?: (openId: string | null) => CommunityPort
  communityAuthor?: CommunityAuthorPort
  mediaForRequest?: (runtimeContext: unknown) => MediaPort | undefined
  topics?: TopicPort
  rankingForRequest?: () => RankingService | undefined
  moderation?: ModerationPort
  now?: () => number
}

export type BusinessHandler = (event: unknown) => Promise<IdentityResponseV1>

type BusinessResponse = IdentityResponseV1 | CommunityResponseV1 | ModerationResponseV1 | CommunityAuthorResponseV1 | TopicResponseV1 | CommunityMediaResponseV1
type BusinessRequest = IdentityRequestV1 | CommunityRequestV1 | ModerationRequestV1 | CommunityAuthorRequestV1 | TopicRequestV1 | CommunityMediaRequestV1
type BusinessDataByOperation = IdentityDataByOperation & CommunityDataByOperation & ModerationDataByOperation & CommunityAuthorDataByOperation & TopicDataByOperation & CommunityMediaDataByOperation

export interface BusinessHandlerWithCommunity {
  <Request extends BusinessRequest>(event: Request, runtimeContext?: unknown): Promise<CloudResponseV1<BusinessDataByOperation[Request['op']]>>
  (event: unknown, runtimeContext?: unknown): Promise<BusinessResponse>
}

type RankedBusinessResponse = BusinessResponse | CloudResponseV1<RankingRouteData>
type RankedBusinessDataByOperation = BusinessDataByOperation & RankingRouteDataByOperation

export interface BusinessHandlerWithRanking {
  <Request extends BusinessRequest | CloudRequestV1<RankingRouteOperation>>(event: Request, runtimeContext?: unknown): Promise<CloudResponseV1<RankedBusinessDataByOperation[Request['op']]>>
  (event: unknown, runtimeContext?: unknown): Promise<RankedBusinessResponse>
}

interface WechatContext {
  APPID?: unknown
  ENV?: unknown
  SOURCE?: unknown
  OPENID?: unknown
}

type IdentityRoutes = {
  [Op in IdentityOperation]: (context: TrustedIdentityContext, sessionToken?: string) => Promise<IdentityResult<IdentityDataByOperation[Op]>>
}

export function createBusinessHandler(options: BusinessHandlerOptions & { community?: undefined, communityForRequest?: undefined, communityAuthor?: undefined, mediaForRequest?: undefined, topics?: undefined, rankingForRequest?: undefined, moderation?: undefined }): BusinessHandler
export function createBusinessHandler(options: BusinessHandlerOptions & { rankingForRequest?: undefined }): BusinessHandlerWithCommunity
export function createBusinessHandler(options: BusinessHandlerOptions): BusinessHandlerWithRanking
export function createBusinessHandler({
  appId,
  environmentId,
  allowDevTools = false,
  readWechatContext,
  identity,
  community,
  communityForRequest,
  communityAuthor,
  mediaForRequest,
  topics,
  rankingForRequest,
  moderation,
  now = Date.now,
}: BusinessHandlerOptions): (event: unknown, runtimeContext?: unknown) => Promise<RankedBusinessResponse> {
  if (!appId || appId.trim() !== appId || !environmentId || environmentId.trim() !== environmentId) {
    throw new Error('业务入口需要配置应用和云环境')
  }

  function verifyContext(value: unknown): TrustedIdentityContext | null {
    if (!value || typeof value !== 'object' || !['APPID', 'ENV', 'SOURCE'].every(key => Object.hasOwn(value, key))) {
      return null
    }
    const { APPID, ENV, SOURCE, OPENID } = value as WechatContext
    if (APPID !== appId || ENV !== environmentId) {
      return null
    }
    if (SOURCE !== 'wx_client' && !(allowDevTools === true && SOURCE === 'wx_devtools')) {
      return null
    }
    const openId = Object.hasOwn(value, 'OPENID') && typeof OPENID === 'string' && OPENID.trim() === OPENID && OPENID.length > 0 ? OPENID : null
    return { appId, environmentId, openId }
  }

  const routes: IdentityRoutes = {
    'identity.open': async function (context) {
      const result = await identity.open(context)
      if (!result.ok) {
        return result
      }
      const { sessionToken, expiresAtMs, nickname, canModerate } = result.data
      return { ok: true, data: { sessionToken, expiresAtMs, nickname, canModerate } }
    },
    'identity.session': async function (context, sessionToken) {
      const result = await identity.authenticate(context, sessionToken)
      if (!result.ok) {
        return result
      }
      const { expiresAtMs, nickname, canModerate } = result.data
      return { ok: true, data: { expiresAtMs, nickname, canModerate } }
    },
    'identity.close': async function (context, sessionToken) {
      const result = await identity.close(context, sessionToken)
      return result.ok ? { ok: true, data: { closed: true } } : result
    },
  }

  function hasRoute(op: string): op is IdentityOperation {
    return Object.hasOwn(routes, op)
  }

  return async (event, runtimeContext) => {
    const requestId = randomUUID()
    let serverTimeMs: number | undefined
    function failure(code: CloudErrorCode, issue?: CloudIssueV1): CloudFailureV1 {
      const error: CloudFailureV1['error'] = { code, retryable: code === 'UNAVAILABLE' }
      if (issue) {
        error.issues = [issue]
      }
      return { ok: false, error, requestId, serverTimeMs: serverTimeMs ?? Date.now() }
    }

    try {
      const startedAtMs = now()
      if (!Number.isSafeInteger(startedAtMs)) {
        return failure('UNAVAILABLE')
      }
      serverTimeMs = startedAtMs
      const context = verifyContext(await readWechatContext())
      if (!context) {
        return failure('FORBIDDEN')
      }

      const decoded = parseWechatRequest(event)
      if (!decoded.ok) {
        return failure(decoded.code, decoded.issue)
      }
      if (isCommunityRequest(decoded.request)) {
        const requestCommunity = communityForRequest?.(context.openId) ?? community
        const result = await handleCommunityRequest(decoded.request, context, identity, requestCommunity)
        return { ...result, requestId, serverTimeMs }
      }
      if (isMediaRequest(decoded.request)) {
        const result = await handleMediaRequest(decoded.request, context, identity, serverTimeMs, () => mediaForRequest?.(runtimeContext))
        return { ...result, requestId, serverTimeMs }
      }
      if (rankingForRequest && isRankingRequest(decoded.request)) {
        const result = await handleRankingRequest(decoded.request, context, rankingForRequest())
        return { ...result, requestId, serverTimeMs }
      }
      if (moderation && isModerationRequest(decoded.request)) {
        const result = await handleModerationRequest(decoded.request, context, moderation)
        return { ...result, requestId, serverTimeMs }
      }
      if (communityAuthor && isCommunityAuthorRequest(decoded.request)) {
        const result = await handleCommunityAuthorRequest(decoded.request, context, identity, communityAuthor)
        return { ...result, requestId, serverTimeMs }
      }
      if (topics && isTopicRequest(decoded.request)) {
        const result = await handleTopicRequest(decoded.request, context, identity, topics)
        return { ...result, requestId, serverTimeMs }
      }
      const { op, input, sessionToken } = decoded.request
      if (!hasRoute(op)) {
        return failure('BAD_REQUEST', { field: 'op', reason: 'unsupported_operation' })
      }
      if (Reflect.ownKeys(input).length !== 0) {
        return failure('BAD_REQUEST', { field: 'input', reason: 'unknown_field' })
      }

      const result = await routes[op](context, sessionToken)
      return result.ok
        ? { ok: true, data: result.data, requestId, serverTimeMs }
        : failure(result.code)
    }
    catch {
      return failure('UNAVAILABLE')
    }
  }
}
