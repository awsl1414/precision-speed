import type { CloudErrorCode, CloudIssueV1 } from '../../../shared/cloud/index.ts'
import type { ReportOutcome, ReportReason, ReportTarget } from '../../../shared/cloud/moderation.ts'
import type { CommunityReader, CommunityTransaction, PostRecord, PublicationCandidates, PublicationScan } from '../community/contracts.ts'
import type { IdentityPort, TrustedIdentityContext } from '../identity/index.ts'

export interface ReportRecord extends ReportTarget {
  readonly reportId: string
  readonly reporterId: string
  readonly reason: ReportReason
  readonly reportedAtMs: number
}

export type ReportCaseRecord = ReportTarget & {
  readonly preview: string
  readonly targetRevision: number
} & ({ readonly state: 'pending' } | {
  readonly state: 'processed'
  readonly outcome: ReportOutcome
  readonly processedAtMs: number
  readonly purgeAtMs: number
})

export interface ModerationActionRecord extends ReportTarget {
  readonly actionId: string
  readonly actorId: string
  readonly action: 'takeDown'
  readonly outcome: ReportOutcome
  readonly targetRevision: number
  readonly processedAtMs: number
  readonly requestId: string
  readonly purgeAtMs: number
}

export interface ModerationReceipt {
  readonly payloadDigest: string
  readonly result: 'submitted' | 'duplicate' | 'processed'
  readonly reportId: string
  readonly purgeAtMs: number
}

export interface ReportCaseWriter {
  getCase: (target: ReportTarget) => Promise<ReportCaseRecord | null>
  putCase: (record: ReportCaseRecord) => Promise<void>
}

interface ReportReader extends Pick<ReportCaseWriter, 'getCase'> {
  getReport: (reportId: string) => Promise<ReportRecord | null>
}

export interface ModerationStore extends ReportReader {
  scanReports: (query: PublicationScan) => Promise<PublicationCandidates>
}

export interface ModerationTransaction extends CommunityReader, Pick<CommunityTransaction, 'putPost' | 'putReply'>, ReportReader, ReportCaseWriter {
  putReport: (record: ReportRecord) => Promise<void>
  putAction: (record: ModerationActionRecord) => Promise<void>
  getModerationReceipt: (key: string) => Promise<ModerationReceipt | null>
  putModerationReceipt: (key: string, receipt: ModerationReceipt) => Promise<void>
  stageTakeDownEffects: (removal: ReportTarget & {
    targetRevision: number
    processedAtMs: number
    purgeAtMs: number
  }, previousPost?: PostRecord) => Promise<void>
}

export interface ModerationDependencies {
  identity: Pick<IdentityPort, 'authenticate' | 'requireMaintainer'>
  store: ModerationStore
  runTransaction: <T>(work: (transaction: ModerationTransaction) => Promise<T>) => Promise<T>
  now: () => number
  cursorSigningKey: Uint8Array
  readEvidenceImageIds?: (context: TrustedIdentityContext, evidence: {
    reportId: string
    postId: string
    targetRevision: number
    imageIds: readonly string[]
  }) => Promise<readonly string[]>
}

type ModerationErrorCode = Extract<CloudErrorCode, 'BAD_REQUEST' | 'AUTH_REQUIRED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'REQUEST_EXPIRED' | 'CURSOR_INVALID' | 'UNAVAILABLE'>

export class ModerationError extends Error {
  readonly code: ModerationErrorCode
  readonly retryable: boolean
  readonly issues?: CloudIssueV1[]

  constructor(code: ModerationErrorCode, issues?: CloudIssueV1[]) {
    super(code)
    this.code = code
    this.retryable = code === 'UNAVAILABLE'
    if (issues?.length) {
      this.issues = issues
    }
  }
}
