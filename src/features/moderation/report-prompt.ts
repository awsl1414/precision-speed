import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'
import type { ReportReason, ReportTarget } from '../../../shared/cloud/moderation.ts'
import type { createIdentityClient } from '../identity/index.ts'
import type { ModerationClient } from './client.ts'
import { ModerationError } from './client.ts'
import { describeModerationError } from './presentation.ts'

interface ReportDraft {
  reason?: ReportReason
  mutation?: CloudMutationV1
  error?: { message: string, retryable: boolean }
}

type ReportPhase = 'editing' | 'checking' | 'submitting' | 'submitted' | 'duplicate'
export type ReportResult = Extract<ReportPhase, 'submitted' | 'duplicate'>

export interface ReportPromptState {
  phase: ReportPhase
  reason?: ReportReason
  error?: ReportDraft['error']
  reasonLocked: boolean
}

interface ReportPromptDependencies {
  identity: Pick<ReturnType<typeof createIdentityClient>, 'ensureSession' | 'invalidateSession'>
  submit: ModerationClient['submit']
  /** 返回 undefined 表示宿主安全随机源暂不可用，这次提交必须如实拒绝。 */
  newMutation: () => CloudMutationV1 | undefined
  publish: (state: ReportPromptState) => void
}

export function createReportPrompt({ identity, submit, newMutation, publish }: ReportPromptDependencies) {
  const drafts = new Map<string, ReportDraft>()
  let active: { key: string, target: ReportTarget, draft: ReportDraft, phase: ReportPhase } | undefined

  function update() {
    publish({
      phase: active?.phase ?? 'editing',
      reason: active?.draft.reason,
      reasonLocked: !!active?.draft.mutation,
      error: active?.draft.error,
    })
  }

  function open(target: ReportTarget | null) {
    if (!target) {
      active = undefined
      update()
      return
    }
    const key = `${target.targetType}:${target.targetId}`
    if (active?.key === key) {
      return
    }
    active = { key, target: { ...target }, draft: drafts.get(key) ?? {}, phase: 'editing' }
    update()
  }

  function select(reason: ReportReason) {
    if (active?.phase !== 'editing' || active.draft.mutation || active.draft.error?.retryable === false) {
      return
    }
    active.draft.reason = reason
    active.draft.error = undefined
    update()
  }

  async function confirm(): Promise<ReportResult | undefined> {
    const entry = active
    const reason = entry?.draft.reason
    if (!entry || entry.phase !== 'editing' || !reason || entry.draft.error?.retryable === false) {
      return
    }

    const { draft } = entry
    entry.phase = 'checking'
    draft.error = undefined
    update()
    try {
      const session = await identity.ensureSession('report')
      if (entry !== active) {
        return
      }
      if (session.status === 'failed') {
        throw new ModerationError(session.error)
      }
      if (session.status !== 'ready') {
        return
      }

      entry.phase = 'submitting'
      if (!draft.mutation) {
        const mutation = newMutation()
        if (!mutation) {
          throw new ModerationError({ code: 'UNAVAILABLE', retryable: true })
        }
        draft.mutation = mutation
      }
      drafts.set(entry.key, draft)
      update()
      const { sessionToken } = session.credential
      try {
        const { result } = await submit({ ...entry.target, reason }, sessionToken, draft.mutation)
        drafts.delete(entry.key)
        entry.phase = result
        return entry === active ? result : undefined
      }
      catch (error) {
        if (error instanceof ModerationError && error.code === 'AUTH_REQUIRED') {
          identity.invalidateSession(sessionToken)
          if (entry === active) {
            entry.phase = 'checking'
            update()
            const renewed = await identity.ensureSession('report')
            if (renewed.status === 'failed') {
              throw new ModerationError(renewed.error)
            }
          }
          return
        }
        throw error
      }
    }
    catch (error) {
      if (error instanceof ModerationError && (error.code === 'REQUEST_EXPIRED' || error.code === 'CONFLICT')) {
        draft.mutation = undefined
        draft.error = { message: '请重新确认提交。若此前已提交，将显示已举报。', retryable: true }
      }
      else if (error instanceof ModerationError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) {
        draft.error = {
          message: error.code === 'FORBIDDEN' ? '无法举报自己的内容。' : '这条内容已不可用。',
          retryable: false,
        }
        drafts.delete(entry.key)
      }
      else {
        draft.error = {
          message: describeModerationError(error, '提交失败，已保留举报原因。'),
          retryable: !(error instanceof ModerationError) || error.retryable,
        }
        if (!draft.error.retryable) {
          drafts.delete(entry.key)
        }
      }
    }
    finally {
      if (entry.phase === 'checking' || entry.phase === 'submitting') {
        entry.phase = 'editing'
      }
      if (entry === active) {
        update()
      }
    }
  }

  return { open, select, confirm }
}
