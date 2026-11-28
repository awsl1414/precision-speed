import type { CloudFailureV1 } from '../../../../shared/cloud/index.ts'
import type { TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { RankCompareData, RankingResult, RankingService, RankListData, RankStatusData } from '../../../modules/ranking/index.ts'
import type { WireRequest } from './request.ts'

export type RankingRouteData = RankListData | RankCompareData | RankStatusData

type Route = (ranking: RankingService, request: WireRequest, context: TrustedIdentityContext) => Promise<RankingResult<RankingRouteData>>

const routes = {
  'ranking.list': (ranking, request, context) => ranking.list(context, request.input, request.sessionToken),
  'ranking.compare': (ranking, request, context) => ranking.compare(context, request.input),
  'ranking.status': (ranking, request, context) => ranking.status(context, request.input, request.sessionToken),
  'ranking.publish': (ranking, request, context) => ranking.publish(context, request.input, request.mutation, request.sessionToken),
  'ranking.withdraw': (ranking, request, context) => ranking.withdraw(context, request.input, request.mutation, request.sessionToken),
} satisfies Record<string, Route>

type RankingWireRequest = WireRequest & { op: keyof typeof routes }

export function isRankingRequest(request: WireRequest): request is RankingWireRequest {
  return Object.hasOwn(routes, request.op)
}

export async function handleRankingRequest(
  request: RankingWireRequest,
  context: TrustedIdentityContext,
  ranking?: RankingService,
): Promise<{ ok: true, data: RankingRouteData } | { ok: false, error: CloudFailureV1['error'] }> {
  if (!ranking) {
    return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } }
  }
  if (request.mutation !== undefined && request.op !== 'ranking.publish' && request.op !== 'ranking.withdraw') {
    return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason: 'unexpected_mutation' }] } }
  }

  const result = await routes[request.op](ranking, request, context)
  if (result.ok) {
    return result
  }
  const { code, issue } = result
  return { ok: false, error: { code, retryable: code === 'RATE_LIMITED' || code === 'UNAVAILABLE', ...(issue ? { issues: [issue] } : {}) } }
}
