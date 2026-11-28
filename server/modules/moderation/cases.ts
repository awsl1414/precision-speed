import type { ReportOutcome, ReportTarget } from '../../../shared/cloud/moderation.ts'
import type { ReportCaseRecord, ReportCaseWriter } from './ports.ts'
import { createHash } from 'node:crypto'
import { dayMs } from '../community/input.ts'

export const moderationRetentionMs = 30 * dayMs

export function digest(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function moderationCaseId({ targetType, targetId }: ReportTarget): string {
  return digest('moderation.case', targetType, targetId)
}

export function processedCase(record: ReportCaseRecord, outcome: ReportOutcome, targetRevision: number, processedAtMs: number) {
  return {
    ...record,
    state: 'processed' as const,
    outcome,
    targetRevision,
    processedAtMs,
    purgeAtMs: processedAtMs + moderationRetentionMs,
  }
}

export async function closeReportCaseForAuthorDeletion(
  tx: ReportCaseWriter,
  target: ReportTarget,
  targetRevision: number,
  removedAtMs: number,
): Promise<void> {
  const record = await tx.getCase(target)
  if (record?.state === 'pending') {
    await tx.putCase(processedCase(record, 'targetRemoved', targetRevision, removedAtMs))
  }
}
