import type { CloudMutationV1, CloudPageV1 } from '../../../shared/cloud/index.ts'
import type {
  ModerationDataByOperation,
  ReportDetail,
  ReportItem,
} from '../../../shared/cloud/moderation.ts'
import type { HubCommunityPort, HubCommunityTermination, HubSessionSnapshot } from '../../platform/hub/community-port.ts'
import type { HubBodyValue, HubHttpRequest, HubHttpResponse, HubTask } from '../../platform/hub/transport.ts'
import type { WirePage } from '../community/hub-r7-contract.ts'
import type { CommunityFailure } from '../community/hub-r7-response.ts'
import type { ModerationPort } from './client.ts'
import { requestPolicy } from '../../platform/hub/transport.ts'
import { integer, pathSegment, positive, record, string, text } from '../community/hub-r7-contract.ts'
import { decode, fail, ok, sessionTermination } from '../community/hub-r7-response.ts'
import { hubErrorCodes } from '../community/hub-read.ts'
import { ModerationError } from './client.ts'

/**
 * Hub 举报端口。四个 method/path 与 Hub `precision_speed_community/moderation.rs` 对齐：
 * `POST /reports` 普通成员可发，`GET /reports`、`GET /reports/{id}`、`POST /reports/{id}/resolution`
 * 由 Hub 查维护角色表，非维护者一律 403。前端不预判权限，由服务端结论落到页面的
 * `FORBIDDEN` 状态，避免伪造能力判断。
 */
type Guard<T> = (value: unknown) => value is T

const ACTION_KEY = /^[\x21-\x7E]{1,128}$/
const REPORT_ROOT = '/precision-speed/community'

type MemberSession = Extract<HubSessionSnapshot, { kind: 'member' }>

const itemFields = ['reportId', 'targetType', 'preview', 'reason', 'reportedAtMs', 'state', 'outcome']
const detailFields = [...itemFields, 'targetRevision', 'postId', 'category', 'title', 'body']

interface WireReport {
  readonly reportId: string
  readonly targetType: 'post' | 'reply'
  readonly preview: string
  readonly reason: ReportItem['reason']
  readonly reportedAtMs: number
  readonly state: 'pending' | 'processed'
  readonly outcome?: 'takenDown' | 'targetRemoved'
}

interface WireDetail extends WireReport {
  readonly targetRevision: number
  readonly postId?: string
  readonly category?: 'networkExperience' | 'broadbandPlan'
  readonly title?: string
  readonly body?: string
}

type WireReportPage = WirePage<WireReport>

function hasOnly(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(value).every(key => fields.includes(key))
}

function isReportCore(value: Record<string, unknown>): boolean {
  const { reportId, preview, reason, reportedAtMs, state, outcome } = value
  // Hub 的 `state` 只允许 pending/processed；`outcome` 与 processed 互为一对，缺一不可。
  return text(reportId) && (value.targetType === 'post' || value.targetType === 'reply')
    && string(preview) && integer(reportedAtMs)
    && (reason === 'spam' || reason === 'personalInfo' || reason === 'inappropriate' || reason === 'other')
    && (state === 'pending' ? outcome === undefined : state === 'processed' && (outcome === 'takenDown' || outcome === 'targetRemoved'))
}

function isWireReport(value: unknown): value is WireReport {
  if (!record(value) || !hasOnly(value, itemFields)) {
    return false
  }
  return isReportCore(value)
}

function isWireDetail(value: unknown): value is WireDetail {
  if (!record(value) || !hasOnly(value, detailFields) || !isReportCore(value) || !positive(value.targetRevision)) {
    return false
  }
  const { targetType, postId, category, title, body } = value
  return (postId === undefined || (targetType === 'post' && text(postId)))
    && (category === undefined || (targetType === 'post' && (category === 'networkExperience' || category === 'broadbandPlan')))
    && (title === undefined || (targetType === 'post' && string(title)))
    && (body === undefined || string(body))
}

function isWirePage(value: unknown, limit: number): value is WireReportPage {
  if (!record(value) || !hasOnly(value, ['items', 'nextCursor', 'asOfMs'])) {
    return false
  }
  const { items, nextCursor, asOfMs } = value
  return integer(asOfMs) && (nextCursor === null || text(nextCursor))
    && Array.isArray(items) && items.length <= limit
    && Array.from(items).every(item => isWireReport(item) && item.reportedAtMs <= asOfMs)
}

const isConfirmation: Guard<ModerationDataByOperation['community.report']> = (value): value is ModerationDataByOperation['community.report'] =>
  record(value) && hasOnly(value, ['result', 'reportId'])
  && (value.result === 'submitted' || value.result === 'duplicate') && text(value.reportId)

const isResolution: Guard<ModerationDataByOperation['moderation.takeDown']> = (value): value is ModerationDataByOperation['moderation.takeDown'] =>
  record(value) && hasOnly(value, ['reportId', 'state', 'outcome', 'processedAtMs'])
  && text(value.reportId) && value.state === 'processed'
  && (value.outcome === 'takenDown' || value.outcome === 'targetRemoved') && integer(value.processedAtMs)

function toItem(wire: WireReport): ReportItem {
  const base = {
    reportId: wire.reportId,
    targetType: wire.targetType,
    preview: wire.preview,
    reason: wire.reason,
    reportedAtMs: wire.reportedAtMs,
  }
  // 账本状态归一到页面已有的判别联合：processed 必定带 outcome，pending 必定没有。
  return wire.state === 'processed'
    ? { ...base, state: 'processed', outcome: wire.outcome as 'takenDown' | 'targetRemoved' }
    : { ...base, state: 'pending' }
}

function toDetail(wire: WireDetail): ReportDetail {
  return {
    ...toItem(wire),
    targetRevision: wire.targetRevision,
    ...(wire.postId === undefined ? {} : { postId: wire.postId }),
    ...(wire.category === undefined ? {} : { category: wire.category }),
    ...(wire.title === undefined ? {} : { title: wire.title }),
    ...(wire.body === undefined ? {} : { body: wire.body }),
    // Hub 的举报详情不带图片引用；补空集合让图片组件保持关闭，而不是伪造附件。
    imageIds: [],
  }
}

/**
 * 会话句柄格式与 `features/identity/hub-identity.ts` 的 `credentialOf` 一一对应：
 * 页面拿到的是本地句柄，真实 Bearer 只在 B6 内核里。两处必须同步修改。
 */
function handleOf(session: MemberSession): string {
  return `hub:${session.generation}:${session.userId}`
}
function usable(input: HubCommunityPort | undefined): HubCommunityPort | undefined {
  return input && typeof input.appBase === 'string' && !!input.appBase
    && typeof input.environment === 'string' && !!input.environment
    ? input
    : undefined
}

function unusable(): ModerationError {
  return new ModerationError({ code: 'UNAVAILABLE', retryable: true })
}

export function createHubModerationClient(input: HubCommunityPort | undefined): ModerationPort {
  const port = usable(input)
  const root = port ? `${port.appBase}${REPORT_ROOT}` : ''

  /** 缺端口按不可用，缺会话或句柄与当前代次不符按需要登录；两者都不发自造令牌的请求。 */
  function sessionFor(sessionToken: string): MemberSession {
    if (!port) {
      throw unusable()
    }
    const current = port.current()
    if (!current || current.kind !== 'member' || handleOf(current) !== sessionToken) {
      throw new ModerationError({ code: 'AUTH_REQUIRED', retryable: false })
    }
    return current
  }

  function action(mutation: CloudMutationV1): { key: string, startedAtMs: number } {
    if (!mutation || !ACTION_KEY.test(mutation.requestId)
      || !Number.isSafeInteger(mutation.startedAtMs) || mutation.startedAtMs < 0) {
      throw new ModerationError({ code: 'BAD_REQUEST', retryable: false })
    }
    return { key: mutation.requestId, startedAtMs: mutation.startedAtMs }
  }

  function send<T>(
    session: MemberSession,
    method: 'GET' | 'POST',
    path: string,
    statuses: readonly number[],
    guard: Guard<T>,
    write?: { readonly action: { readonly key: string, readonly startedAtMs: number }, readonly body?: HubBodyValue },
  ): HubTask<T> {
    if (!port) {
      // 缺端口时不给宿主发任何请求，按不可用拒绝。
      return { result: Promise.reject(unusable()), cancel: () => {} }
    }
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' }
    if (write) {
      headers['Idempotency-Key'] = write.action.key
      headers['X-Mutation-Started-At-Ms'] = String(write.action.startedAtMs)
    }
    if (write?.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    const request: HubHttpRequest = {
      url: `${root}${path}`,
      method,
      headers,
      ...(write?.body === undefined ? {} : { body: { ...(write.body as Readonly<Record<string, HubBodyValue>>) } }),
      ...requestPolicy,
    }
    let settle!: (value: T) => void
    let reject!: (error: ModerationError) => void
    const result = new Promise<T>((resolve, failRequest) => {
      settle = resolve
      reject = failRequest
    })
    function finish(value: { readonly ok: true, readonly value: T } | { readonly ok: false, readonly error: CommunityFailure }) {
      if (value.ok) {
        settle(value.value)
      }
      else {
        reject(new ModerationError({ code: hubErrorCodes[value.error.code], retryable: value.error.retryable }))
      }
    }
    function terminate(reason: HubCommunityTermination) {
      finish(sessionTermination(reason))
    }
    let task: HubTask<HubHttpResponse> | undefined
    try {
      task = port.requestOnce(session, request, terminate)
      // 内核拒绝（取消、换号、传输失败）在这里统一折成不可用，业务层只见到 ModerationError。
      void task.result.then((response) => {
        const decoded = decode(response, statuses, guard, false)
        finish(decoded.ok ? ok(decoded.value.data) : decoded)
      }, () => finish(fail('UNAVAILABLE')))
    }
    catch {
      finish(fail('UNAVAILABLE'))
    }
    return {
      result,
      cancel: () => {
        finish(fail('CANCELLED'))
        task?.cancel()
      },
    }
  }

  function pageQuery(input: { state?: 'pending' | 'processed', cursor?: string, limit?: number }) {
    const { state, cursor, limit = 20 } = input
    if (!positive(limit) || limit > 50 || (state !== undefined && state !== 'pending' && state !== 'processed')) {
      throw new ModerationError({ code: 'BAD_REQUEST', retryable: false })
    }
    const encoded = cursor === undefined ? undefined : pathSegment(cursor)
    if (cursor !== undefined && !encoded) {
      throw new ModerationError({ code: 'CURSOR_INVALID', retryable: false })
    }
    const pairs = [`limit=${limit}`]
    if (state !== undefined) {
      pairs.push(`state=${state}`)
    }
    if (encoded !== undefined) {
      pairs.push(`cursor=${encoded}`)
    }
    return `?${pairs.join('&')}`
  }

  return {
    async submit(input, sessionToken, mutation) {
      const session = sessionFor(sessionToken)
      const body: HubBodyValue = Object.freeze({ targetType: input.targetType, targetId: input.targetId, reason: input.reason })
      return await send(session, 'POST', '/reports', [200, 201], isConfirmation, { action: action(mutation), body }).result
    },
    async list(input, sessionToken) {
      const session = sessionFor(sessionToken)
      const query = pageQuery(input)
      const limit = input.limit ?? 20
      const page = await send(session, 'GET', `/reports${query}`, [200], (value): value is WireReportPage => isWirePage(value, limit)).result
      return { items: page.items.map(toItem), nextCursor: page.nextCursor, asOfMs: page.asOfMs } satisfies CloudPageV1<ReportItem>
    },
    async detail(reportId, sessionToken) {
      const session = sessionFor(sessionToken)
      const id = pathSegment(reportId)
      if (!id) {
        throw new ModerationError({ code: 'NOT_FOUND', retryable: false })
      }
      const detail = await send(session, 'GET', `/reports/${id}`, [200], (value): value is WireDetail => isWireDetail(value) && value.reportId === reportId).result
      return toDetail(detail)
    },
    async takeDown(input, sessionToken, mutation) {
      const session = sessionFor(sessionToken)
      const id = pathSegment(input.reportId)
      if (!id) {
        throw new ModerationError({ code: 'NOT_FOUND', retryable: false })
      }
      const body: HubBodyValue = Object.freeze({ expectedTargetRevision: input.expectedTargetRevision })
      const resolution = await send(
        session,
        'POST',
        `/reports/${id}/resolution`,
        [200],
        (value): value is ModerationDataByOperation['moderation.takeDown'] => isResolution(value) && value.reportId === input.reportId,
        { action: action(mutation), body },
      ).result
      return resolution
    },
  }
}
