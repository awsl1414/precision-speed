export interface ReportingScope {
  readonly deployment: string
  readonly apiTarget: string
  readonly appId: string
  readonly subjectKind: 'guest' | 'member'
  readonly subjectId: string
  readonly credentialInstance: object
  readonly continuity: object
}

export interface ReportingAuthorization {
  readonly scope: ReportingScope
  readonly credentialExpiresAtMs: number
  readonly consent: {
    readonly revision: string
    readonly noticeVersion: string
    readonly grantedAtMs: number
    readonly expiresAtMs: number
  }
  readonly policy: {
    readonly noticeVersion: string
    readonly expiresAtMs: number
    readonly maxSubmitAgeMs: number
    readonly receiptWindowMs: number
  }
}

export interface Summary {
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

export interface SaveBody {
  readonly summary: Summary
  readonly consentRevision: string
}

export interface SaveReceipt {
  readonly resultId: string
  readonly revision: string
  readonly retainedUntilMs: number
  readonly comparisonKey: string
}

export interface SaveRegistration {
  readonly maxDownloadBps: number
  readonly maxUploadBps: number
  readonly maxLatencyMs: number
}

interface DirectionReading {
  readonly bytes: number
  readonly elapsedMs: number
}

export interface MeasurementGeneration {
  readonly purpose: 'original-result-round'
}

export interface QualifiedCompletion {
  readonly kind: 'qualified'
  readonly generation: MeasurementGeneration
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly download: DirectionReading
  readonly upload: DirectionReading
  readonly latencyMs: number
}

export interface MeasurementRun {
  readonly result: Promise<QualifiedCompletion | { readonly kind: 'not-qualified' }>
  readonly cancel: () => void
}

export interface SaveOperation {
  readonly scope: ReportingScope
  readonly roundId: string
  readonly authorizeSend: (exactScope: ReportingScope) => boolean
}

export interface ScopedResponse {
  readonly scope: ReportingScope
  readonly status: number
  readonly body: unknown
}

export interface ReportingPorts {
  readonly now: () => number
  readonly createSecureUuidV4: () => string | undefined
  readonly readAuthorization: () => ReportingAuthorization | undefined
  readonly readSaveRegistration: (scope: ReportingScope, nodeId: string, methodId: string) => SaveRegistration | undefined
  readonly startMeasurement: (generation: MeasurementGeneration, readOriginalScope: () => ReportingScope | undefined) => MeasurementRun
  readonly save: (operation: SaveOperation, body: SaveBody) => Promise<ScopedResponse>
  readonly readSaveReceipt: (operation: SaveOperation) => Promise<ScopedResponse>
}

export type ReportingStatus
  = | { readonly kind: 'local-only' | 'ready' | 'sending' | 'pending' | 'checking' }
    | { readonly kind: 'confirmed', readonly scope: ReportingScope, readonly roundId: string, readonly receipt: SaveReceipt }

export interface ReportingRound {
  readonly localResult: Promise<Summary | undefined>
  readonly cancel: () => void
  readonly status: () => ReportingStatus
  readonly dispatch: () => Promise<void>
  readonly checkReceipt: () => Promise<void>
}
