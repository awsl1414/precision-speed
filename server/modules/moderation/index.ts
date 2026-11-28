import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { ModerationDataByOperation, ModerationInputByOperation, ModerationMutationOperation, ReportDetail, ReportItem, ReportTarget } from '../../../shared/cloud/moderation.ts'
import type { CommunityReader, PostRecord, ReplyRecord } from '../community/contracts.ts'
import type { TrustedIdentityContext } from '../identity/index.ts'
import type { ModerationDependencies, ModerationReceipt, ModerationStore, ModerationTransaction, ReportCaseRecord, ReportRecord } from './ports.ts'
import { CommunityError } from '../community/contracts.ts'
import { excerpt, fields, identifier, mutationId } from '../community/input.ts'
import { readPage } from '../community/pagination.ts'
import { digest, moderationCaseId, moderationRetentionMs, processedCase } from './cases.ts'
import { ModerationError } from './ports.ts'

export { closeReportCaseForAuthorDeletion } from './cases.ts'
export * from './ports.ts'
export { moderationCaseId, moderationRetentionMs }

type ReadReport = Pick<ModerationStore, 'getCase' | 'getReport'>
type TakeDownData = ModerationDataByOperation['moderation.takeDown']
const issueFields = new Set(['input', 'targetId', 'reportId', 'limit', 'mutation.requestId', 'mutation.startedAtMs'])

function invalid(field: string): never {
  throw new ModerationError('BAD_REQUEST', [{ field, reason: 'invalid' }])
}

async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch (error) {
    if (error instanceof ModerationError) {
      throw error
    }
    if (error instanceof CommunityError) {
      if (error.code === 'BAD_REQUEST') {
        const issues = error.issues?.flatMap(({ field, reason }) => {
          if (reason === 'unknown') {
            return [{ field: 'input', reason }]
          }
          return reason === 'invalid' && issueFields.has(field) ? [{ field, reason }] : []
        })
        throw new ModerationError(error.code, issues)
      }
      if (error.code === 'CURSOR_INVALID' || error.code === 'REQUEST_EXPIRED') {
        throw new ModerationError(error.code)
      }
    }
    throw new ModerationError('UNAVAILABLE')
  }
}

function reportInput(input: unknown): ModerationInputByOperation['community.report'] {
  const { targetType, targetId, reason } = fields(input, ['targetType', 'targetId', 'reason'])
  if (targetType !== 'post' && targetType !== 'reply') {
    invalid('targetType')
  }
  if (reason !== 'spam' && reason !== 'personalInfo' && reason !== 'inappropriate' && reason !== 'other') {
    invalid('reason')
  }
  return { targetType, targetId: identifier(targetId, 'targetId'), reason }
}

function takeDownInput(input: unknown) {
  const { reportId, expectedTargetRevision } = fields(input, ['reportId', 'expectedTargetRevision'])
  if (typeof expectedTargetRevision !== 'number' || !Number.isSafeInteger(expectedTargetRevision) || expectedTargetRevision < 1) {
    invalid('expectedTargetRevision')
  }
  return { reportId: identifier(reportId, 'reportId'), expectedTargetRevision }
}

function mutationRequest(actorId: string, op: ModerationMutationOperation, mutation: CloudMutationV1 | undefined, input: object, now: number) {
  if (!mutation) {
    invalid('mutation')
  }
  const requestId = mutationId(mutation, now)
  return {
    requestId,
    key: digest('moderation.mutation', actorId, op, requestId),
    payloadDigest: digest('moderation.payload', mutation.startedAtMs, input),
  }
}

type MutationRequest = ReturnType<typeof mutationRequest>

async function receiptFor(tx: ModerationTransaction, request: MutationRequest) {
  const receipt = await tx.getModerationReceipt(request.key)
  if (receipt && receipt.payloadDigest !== request.payloadDigest) {
    throw new ModerationError('CONFLICT')
  }
  return receipt
}

function remember(tx: ModerationTransaction, request: MutationRequest, result: ModerationReceipt['result'], reportId: string, atMs: number) {
  return tx.putModerationReceipt(request.key, { payloadDigest: request.payloadDigest, result, reportId, purgeAtMs: atMs + moderationRetentionMs })
}

async function readTarget(reader: CommunityReader, { targetType, targetId }: ReportTarget) {
  return targetType === 'post'
    ? { type: 'post' as const, record: await reader.getPost(targetId) }
    : { type: 'reply' as const, record: await reader.getReply(targetId) }
}

type Target = Awaited<ReturnType<typeof readTarget>>

function isPublic(record: PostRecord | ReplyRecord | null): record is (PostRecord | ReplyRecord) & { state: 'published' } {
  return record?.state === 'published' && Number.isSafeInteger(record.publishedAtMs)
}

function targetRevision(target: Target, fallback: number): number {
  if (target.type === 'post') {
    return target.record?.revision ?? fallback
  }
  return 1
}

function projectItem(report: ReportRecord, record: ReportCaseRecord): ReportItem {
  const { reportId, targetType, reason, reportedAtMs } = report
  return {
    reportId,
    targetType,
    preview: record.preview,
    reason,
    reportedAtMs,
    ...(record.state === 'processed' ? { state: 'processed', outcome: record.outcome } : { state: 'pending' }),
  }
}

async function readReport(reader: ReadReport, reportId: string, now: number) {
  const report = await reader.getReport(reportId)
  if (!report) {
    return null
  }
  const record = await reader.getCase(report)
  return record && (record.state === 'pending' || record.purgeAtMs > now) ? { report, record } : null
}

async function stageTakeDown(tx: ModerationTransaction, target: Target, processed: Extract<ReportCaseRecord, { state: 'processed' }>) {
  if (!target.record) {
    throw new ModerationError('UNAVAILABLE')
  }
  if (target.type === 'post') {
    const post = target.record
    await tx.putPost({ ...post, state: 'takenDown', revision: post.revision + 1, replyCount: 0 })
  }
  else {
    const reply = target.record
    const parent = await tx.getPost(reply.postId)
    if (isPublic(parent)) {
      if (parent.replyCount < 1) {
        throw new ModerationError('UNAVAILABLE')
      }
      await tx.putPost({ ...parent, replyCount: parent.replyCount - 1 })
    }
    await tx.putReply({ ...reply, state: 'takenDown' })
  }
  const { targetType, targetId, targetRevision, processedAtMs, purgeAtMs } = processed
  await tx.stageTakeDownEffects({ targetType, targetId, targetRevision, processedAtMs, purgeAtMs }, target.type === 'post' ? target.record : undefined)
}

export function createModerationService({ identity, store, runTransaction, now, cursorSigningKey, readEvidenceImageIds }: ModerationDependencies) {
  if (cursorSigningKey.byteLength < 32) {
    throw new Error('举报游标签名密钥至少需要 32 字节')
  }

  async function actorFor(context: TrustedIdentityContext, sessionToken: string | undefined, maintainer: boolean) {
    const session = await (maintainer ? identity.requireMaintainer(context, sessionToken) : identity.authenticate(context, sessionToken))
    if (!session.ok) {
      throw new ModerationError(session.code)
    }
    return session.data
  }

  function submitReport(context: TrustedIdentityContext, input: unknown, mutation: CloudMutationV1 | undefined, sessionToken?: string): Promise<ModerationDataByOperation['community.report']> {
    return call(async () => {
      const actor = await actorFor(context, sessionToken, false)
      const { targetType, targetId, reason } = reportInput(input)
      const targetRef = { targetType, targetId }
      const request = mutationRequest(actor.userId, 'community.report', mutation, { ...targetRef, reason }, now())
      const reportId = digest('moderation.report', actor.userId, targetType, targetId)
      return runTransaction(async (tx) => {
        const receipt = await receiptFor(tx, request)
        if (receipt && receipt.result !== 'processed') {
          return { result: receipt.result, reportId: receipt.reportId }
        }

        const reportedAtMs = now()
        if (await tx.getReport(reportId)) {
          await remember(tx, request, 'duplicate', reportId, reportedAtMs)
          return { result: 'duplicate', reportId }
        }

        const target = await readTarget(tx, targetRef)
        if (!isPublic(target.record) || (target.type === 'reply' && !isPublic(await tx.getPost(target.record.postId)))) {
          throw new ModerationError('NOT_FOUND')
        }
        if (target.record.ownerId === actor.userId) {
          throw new ModerationError('FORBIDDEN')
        }
        if (!await tx.getCase(targetRef)) {
          await tx.putCase({
            ...targetRef,
            preview: target.type === 'post' ? target.record.title : excerpt(target.record.body),
            targetRevision: targetRevision(target, 1),
            state: 'pending',
          })
        }
        await tx.putReport({ ...targetRef, reportId, reason, reporterId: actor.userId, reportedAtMs })
        await remember(tx, request, 'submitted', reportId, reportedAtMs)
        return { result: 'submitted', reportId }
      })
    })
  }

  function reports(context: TrustedIdentityContext, input: unknown, sessionToken?: string): Promise<ModerationDataByOperation['moderation.reports']> {
    return call(async () => {
      const actor = await actorFor(context, sessionToken, true)
      const value = fields(input, ['state', 'cursor', 'limit'])
      const { state } = value
      if (state !== undefined && state !== 'pending' && state !== 'processed') {
        invalid('state')
      }
      const asOfMs = now()
      // 社区游标的类型只声明了社区路由，运行时按路由和筛选条件原样签名及校验。
      const scope = { op: 'moderation.reports', filters: state === undefined ? {} : { state } } as unknown as Parameters<typeof readPage>[1]
      const cases = new Map<string, Promise<ReportCaseRecord | null>>()
      const reader: ReadReport = {
        getReport: id => store.getReport(id),
        getCase(target) {
          const key = moderationCaseId(target)
          const known = cases.get(key)
          if (known) {
            return known
          }
          const record = store.getCase(target)
          cases.set(key, record)
          return record
        },
      }
      return readPage(cursorSigningKey, scope, actor, asOfMs, value, window => store.scanReports(window), async ([time, reportId]) => {
        const found = await readReport(reader, reportId, asOfMs)
        if (!found || found.report.reportedAtMs !== time || (state !== undefined && found.record.state !== state)) {
          return null
        }
        return projectItem(found.report, found.record)
      })
    })
  }

  function report(context: TrustedIdentityContext, input: unknown, sessionToken?: string): Promise<ReportDetail> {
    return call(async () => {
      await actorFor(context, sessionToken, true)
      const reportId = identifier(fields(input, ['reportId']).reportId, 'reportId')
      const { item, target, revision } = await runTransaction(async (tx) => {
        const found = await readReport(tx, reportId, now())
        if (!found) {
          throw new ModerationError('NOT_FOUND')
        }
        const { report, record } = found
        const target = await readTarget(tx, report)
        const revision = record.state === 'pending' ? targetRevision(target, record.targetRevision) : record.targetRevision
        return { item: projectItem(report, record), target, revision }
      })

      const detail: ReportDetail = { ...item, targetRevision: revision, imageIds: [] }
      if (target.record?.body !== undefined) {
        detail.body = target.record.body
      }
      if (target.type !== 'post' || !target.record) {
        return detail
      }
      const { postId, category, title, imageIds } = target.record
      const candidates = imageIds?.filter(id => typeof id === 'string') ?? []
      if (candidates.length && readEvidenceImageIds) {
        const allowed = new Set(await readEvidenceImageIds(context, { reportId, postId, targetRevision: revision, imageIds: candidates }))
        detail.imageIds = [...new Set(candidates.filter(id => allowed.has(id)))]
      }
      return { ...detail, postId, category, title }
    })
  }

  function takeDown(context: TrustedIdentityContext, input: unknown, mutation: CloudMutationV1 | undefined, sessionToken?: string): Promise<TakeDownData> {
    return call(async () => {
      const actor = await actorFor(context, sessionToken, true)
      const parsed = takeDownInput(input)
      const { reportId, expectedTargetRevision } = parsed
      const request = mutationRequest(actor.userId, 'moderation.takeDown', mutation, parsed, now())
      return runTransaction(async (tx) => {
        const receipt = await receiptFor(tx, request)
        const found = await readReport(tx, receipt?.reportId ?? reportId, now())
        if (!found) {
          throw new ModerationError('NOT_FOUND')
        }

        let { record } = found
        const atMs = now()
        if (record.state === 'pending') {
          const target = await readTarget(tx, record)
          const revision = targetRevision(target, record.targetRevision)
          const removed = !target.record || target.record.state === 'deleted'
          const alreadyTakenDown = target.record?.state === 'takenDown'
          if (!removed && !alreadyTakenDown && (!isPublic(target.record) || revision !== expectedTargetRevision)) {
            throw new ModerationError('CONFLICT')
          }
          record = processedCase(record, removed ? 'targetRemoved' : 'takenDown', removed ? record.targetRevision : revision, atMs)
          if (!removed && !alreadyTakenDown) {
            await stageTakeDown(tx, target, record)
          }
          await tx.putCase(record)
          await tx.putAction({
            actionId: request.key,
            actorId: actor.userId,
            action: 'takeDown',
            targetType: record.targetType,
            targetId: record.targetId,
            targetRevision: record.targetRevision,
            outcome: record.outcome,
            processedAtMs: atMs,
            requestId: request.requestId,
            purgeAtMs: record.purgeAtMs,
          })
        }
        if (!receipt) {
          await remember(tx, request, 'processed', reportId, atMs)
        }
        return { reportId, state: record.state, outcome: record.outcome, processedAtMs: record.processedAtMs }
      })
    })
  }

  return { submitReport, reports, report, takeDown }
}
