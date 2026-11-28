import type { CloudFailureV1 } from '../../../../shared/cloud/index.ts'
import type { ModerationDataByOperation, ModerationOperation, ReportItem } from '../../../../shared/cloud/moderation.ts'
import type { TrustedIdentityContext } from '../../../modules/identity/index.ts'
import type { createModerationService } from '../../../modules/moderation/index.ts'
import type { WireRequest } from './request.ts'
import { ModerationError } from '../../../modules/moderation/index.ts'

export type ModerationPort = ReturnType<typeof createModerationService>
export type ModerationRouteData = ModerationDataByOperation[ModerationOperation]
type ModerationWireRequest = WireRequest & { op: ModerationOperation }
type ModerationResult = { ok: true, data: ModerationRouteData } | { ok: false, error: CloudFailureV1['error'] }
type ModerationRoute<Data> = (service: ModerationPort, request: WireRequest, context: TrustedIdentityContext) => Promise<Data>

function projectItem({ reportId, targetType, preview, reason, reportedAtMs, state, outcome }: ReportItem): ReportItem {
  return {
    reportId,
    targetType,
    preview,
    reason,
    reportedAtMs,
    ...(state === 'processed' ? { state, outcome } : { state }),
  }
}

const routes = {
  'community.report': async function (service, { input, sessionToken, mutation }, context) {
    const { result, reportId } = await service.submitReport(context, input, mutation, sessionToken)
    return { result, reportId }
  },
  'moderation.reports': async function (service, { input, sessionToken }, context) {
    const { items, nextCursor, asOfMs } = await service.reports(context, input, sessionToken)
    return { items: items.map(projectItem), nextCursor, asOfMs }
  },
  'moderation.report': async function (service, { input, sessionToken }, context) {
    const detail = await service.report(context, input, sessionToken)
    const { postId, category, title, body, targetRevision, imageIds } = detail
    return {
      ...projectItem(detail),
      ...(postId === undefined ? {} : { postId }),
      ...(category === undefined ? {} : { category }),
      ...(title === undefined ? {} : { title }),
      ...(body === undefined ? {} : { body }),
      targetRevision,
      imageIds: [...imageIds],
    }
  },
  'moderation.takeDown': async function (service, { input, sessionToken, mutation }, context) {
    const { reportId, outcome, processedAtMs } = await service.takeDown(context, input, mutation, sessionToken)
    return { reportId, state: 'processed', outcome, processedAtMs }
  },
} satisfies { [Op in ModerationOperation]: ModerationRoute<ModerationDataByOperation[Op]> }

export function isModerationRequest(request: WireRequest): request is ModerationWireRequest {
  return Object.hasOwn(routes, request.op)
}

function invalidMutation(reason: string): ModerationResult {
  return { ok: false, error: { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason }] } }
}

export async function handleModerationRequest(
  request: ModerationWireRequest,
  context: TrustedIdentityContext,
  service?: ModerationPort,
): Promise<ModerationResult> {
  const unavailable = { ok: false, error: { code: 'UNAVAILABLE', retryable: true } } as const
  if (!service) {
    return unavailable
  }
  const write = request.op === 'community.report' || request.op === 'moderation.takeDown'
  if (write && request.mutation === undefined) {
    return invalidMutation('required')
  }
  if (!write && request.mutation !== undefined) {
    return invalidMutation('unexpected_mutation')
  }
  try {
    return { ok: true, data: await routes[request.op](service, request, context) }
  }
  catch (error) {
    if (!(error instanceof ModerationError)) {
      return unavailable
    }
    const { code, retryable } = error
    const issues = error.issues?.map(({ field, reason, index }) => ({ field, reason, ...(index === undefined ? {} : { index }) }))
    return { ok: false, error: { code, retryable, ...(issues?.length ? { issues } : {}) } }
  }
}
