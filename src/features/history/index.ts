import type { SpeedTestNetworkType, SpeedTestResult } from '../speed-test/index.ts'

export const HISTORY_LIMIT = 100

interface HistoryMeasurementMetadata {
  readonly nodeId?: string
  readonly nodeLabel?: string
  readonly methodId?: string
}

/** 远端私存事实里的原始读数，整数 bit/s；与本机展示精度的 Mbps 是两种值。 */
export interface ResultProvenanceSummary {
  readonly nodeId: string
  readonly methodId: string
  readonly completedAtMs: number
  readonly downloadBps: number
  readonly uploadBps: number
  readonly latencyMs: number
}

/**
 * 一轮成绩成功保存到 Hub 私存后与本机记录持久绑定的回执事实。
 * `scope` 是取得它的身份作用域标识（见 `provenanceScopeKey`）；跨作用域的旧绑定不再提供资格。
 */
export interface ResultProvenance {
  readonly resultId: string
  readonly resultRevision: string
  readonly comparisonKey: string
  readonly retainedUntilMs: number
  readonly summary: ResultProvenanceSummary
  readonly scope: string
}

/** 取得溯源的身份作用域；缺一个维度都算另一份作用域。 */
export interface ProvenanceScope {
  readonly deployment: string
  readonly apiTarget: string
  readonly appId: string
  readonly subjectKind: 'guest' | 'member'
  readonly subjectId: string
}

// 作用域标识要能跨冷启动稳定复现：用不可见的单元分隔符拼接，避免各段取值本身含分隔符时串味。
const SCOPE_SEPARATOR = '\u001F'

export function provenanceScopeKey(scope: ProvenanceScope): string {
  return [scope.deployment, scope.apiTarget, scope.appId, scope.subjectKind, scope.subjectId].join(SCOPE_SEPARATOR)
}

export type ProvenanceAttachStatus = 'attached' | 'not-found' | 'read-failed' | 'write-failed'

type LegacyHistoryRecord = Omit<SpeedTestResult, keyof HistoryMeasurementMetadata> & HistoryMeasurementMetadata & { readonly source?: undefined }
export type V1LocalRecord = Omit<SpeedTestResult, 'id' | 'channelId' | keyof HistoryMeasurementMetadata> & {
  readonly source: 'v1-local'
  readonly nodeId: string
  readonly nodeLabel: string
  readonly channelId?: never
  readonly methodId?: never
  /** 保存回执的持久绑定；未保存到远端、或保存仍在途的成绩没有该字段。 */
  readonly remote?: ResultProvenance
}
export type SpeedHistoryRecord = LegacyHistoryRecord | (V1LocalRecord & { readonly id: string })

export interface SpeedHistoryStorage {
  readonly read: () => unknown
  // 一个快照包含添加和淘汰。适配层必须一次替换，抛出异常时保留原快照。
  readonly write: (records: readonly SpeedHistoryRecord[]) => void
}

export type HistoryPublication
  = | { readonly status: 'private' | 'withdrawn' }
    | { readonly status: 'published' | 'expired', readonly expiresAt: number }

export interface HistoryPublicationPort {
  readonly read: (record: SpeedHistoryRecord) => Promise<HistoryPublication>
  // 由排行接入方完成身份校验。用户取消或撤回未完成时须拒绝，历史据此保留本机成绩。
  readonly withdraw?: (id: string) => Promise<void>
  readonly withDeletionStatus?: (
    record: SpeedHistoryRecord,
    apply: (current: HistoryPublication) => Promise<HistoryDeleteStatus>,
  ) => Promise<HistoryDeleteStatus>
}

type HistoryRead<T>
  = | { readonly status: 'ready', readonly value: T }
    | { readonly status: 'read-failed' }

export type HistorySaveStatus
  = | 'saved'
    | 'already-saved'
    | 'outside-limit'
    | 'invalid-result'
    | 'read-failed'
    | 'write-failed'

export type HistoryDeleteConfirmation = 'local' | 'withdraw'

export type HistoryDeleteStatus
  = | 'deleted'
    | 'not-found'
    | 'busy'
    | 'read-failed'
    | 'write-failed'
    | 'publication-read-failed'
    | 'withdraw-confirmation-required'
    | 'withdraw-failed'

const networkTypes = new Set<SpeedTestNetworkType>(['wifi', '2g', '3g', '4g', '5g', 'unknown'])

const provenanceKeys = new Set(['resultId', 'resultRevision', 'comparisonKey', 'retainedUntilMs', 'summary', 'scope'])
const provenanceSummaryKeys = new Set(['nodeId', 'methodId', 'completedAtMs', 'downloadBps', 'uploadBps', 'latencyMs'])
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function isMetric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isWireId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w.-]/.test(value)
}

function isOpaqueToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value
}

function hasExactKeys(value: Record<string, unknown>, keys: Set<string>): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.size && actual.every(key => keys.has(key))
}

function parseProvenanceSummary(value: unknown, completedAt: number): ResultProvenanceSummary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactKeys(value as Record<string, unknown>, provenanceSummaryKeys)) {
    return
  }
  const { nodeId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs } = value as Record<string, unknown>
  // 原始读数必须是整数 bps：展示精度换算回来的值会因舍入而失真，不能当作远端事实。
  if (!isWireId(nodeId) || !isWireId(methodId) || !isInteger(completedAtMs) || completedAtMs !== completedAt
    || !isInteger(downloadBps) || downloadBps <= 0 || !isInteger(uploadBps) || uploadBps <= 0 || !isInteger(latencyMs)) {
    return
  }
  return { nodeId, methodId, completedAtMs, downloadBps, uploadBps, latencyMs }
}

/**
 * 严格校验并保留溯源绑定。`summary.completedAtMs` 必须等于记录完成时刻：绑定与成绩对不上时
 * 视为损坏条目，整条记录也不读入，避免拿别人的凭证或旧凭证去比较。
 */
function parseProvenance(value: unknown, completedAt: number): ResultProvenance | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactKeys(value as Record<string, unknown>, provenanceKeys)) {
    return
  }
  const { resultId, resultRevision, comparisonKey, retainedUntilMs, summary, scope } = value as Record<string, unknown>
  if (typeof resultId !== 'string' || !uuidV4.test(resultId) || !isOpaqueToken(resultRevision)
    || !isOpaqueToken(comparisonKey) || !isInteger(retainedUntilMs) || typeof scope !== 'string' || !scope.trim()) {
    return
  }
  const parsedSummary = parseProvenanceSummary(summary, completedAt)
  return parsedSummary ? { resultId, resultRevision, comparisonKey, retainedUntilMs, summary: parsedSummary, scope } : undefined
}

function parseResult(input: unknown): SpeedHistoryRecord | null {
  if (typeof input !== 'object' || input === null) {
    return null
  }

  const { id, channelId, completedAt, networkType, latencyMs, downloadMbps, uploadMbps, nodeId, nodeLabel, methodId, source, remote }
    = input as Partial<SpeedHistoryRecord> & { readonly remote?: unknown }
  if (typeof id !== 'string' || !id.trim()
    || !isMetric(completedAt) || completedAt > 8.64e15
    || !networkType || !networkTypes.has(networkType)
    || !isMetric(latencyMs) || !isMetric(downloadMbps) || !isMetric(uploadMbps)) {
    return null
  }
  const readings = { id, completedAt, networkType, latencyMs, downloadMbps, uploadMbps }
  if (source === 'v1-local') {
    if (!id.startsWith('local-v1-') || typeof nodeId !== 'string' || nodeId.length === 0 || typeof nodeLabel !== 'string') {
      return null
    }
    // 存量记录没有该字段，解析为无溯源：不迁移、不推断，旧成绩就是不提供比较与公开。
    const provenance = remote === undefined ? undefined : parseProvenance(remote, completedAt)
    if (remote !== undefined && !provenance) {
      return null
    }
    return { ...readings, source, nodeId, nodeLabel, ...(provenance ? { remote: provenance } : {}) }
  }
  if (source !== undefined || typeof channelId !== 'string' || !channelId.trim()) {
    return null
  }

  return {
    ...readings,
    channelId,
    ...(typeof nodeId === 'string' ? { nodeId } : {}),
    ...(typeof nodeLabel === 'string' ? { nodeLabel } : {}),
    ...(typeof methodId === 'string' ? { methodId } : {}),
  }
}

function normalizeRecords(records: SpeedHistoryRecord[]): SpeedHistoryRecord[] {
  const ids = new Set<string>()
  return records.sort((a, b) => b.completedAt - a.completedAt).filter((record) => {
    if (ids.has(record.id)) {
      return false
    }
    ids.add(record.id)
    return true
  }).slice(0, HISTORY_LIMIT)
}

export function createLocalSpeedHistory(storage: SpeedHistoryStorage) {
  const deletionListeners = new Set<(id: string) => void>()
  let sequence = 0
  // 这只给设备记录分配键。私存必须另用可信安全随机源生成 UUID。
  const localNamespace = Math.random().toString(36).slice(2)

  function list(): HistoryRead<readonly SpeedHistoryRecord[]> {
    try {
      const stored = storage.read()
      if (stored === undefined) {
        return { status: 'ready', value: [] }
      }
      if (!Array.isArray(stored)) {
        return { status: 'read-failed' }
      }

      const records: SpeedHistoryRecord[] = []
      for (const input of stored) {
        const record = parseResult(input)
        if (record) {
          records.push(record)
        }
      }
      return { status: 'ready', value: normalizeRecords(records) }
    }
    catch {
      return { status: 'read-failed' }
    }
  }

  function getRecord(id: string): HistoryRead<SpeedHistoryRecord | null> {
    const history = list()
    if (history.status === 'read-failed') {
      return history
    }
    return { status: 'ready', value: history.value.find(record => record.id === id) ?? null }
  }

  function append(record: SpeedHistoryRecord, records: readonly SpeedHistoryRecord[]): HistorySaveStatus {
    if (records.some(existing => existing.id === record.id)) {
      return 'already-saved'
    }

    const next = normalizeRecords([record, ...records])
    if (!next.includes(record)) {
      return 'outside-limit'
    }
    try {
      storage.write(next)
      return 'saved'
    }
    catch {
      return 'write-failed'
    }
  }

  function saveSuccessfulResult(result: SpeedHistoryRecord): HistorySaveStatus {
    const record = parseResult(result)
    if (!record) {
      return 'invalid-result'
    }
    const history = list()
    if (history.status === 'read-failed') {
      return 'read-failed'
    }
    return append(record, history.value)
  }

  function saveV1Completion(readings: V1LocalRecord): { readonly id: string } | undefined {
    const history = list()
    if (history.status === 'read-failed') {
      return
    }
    let id: string
    do {
      id = `local-v1-${readings.completedAt}-${localNamespace}-${++sequence}`
    } while (history.value.some(record => record.id === id))
    const record = parseResult({ ...readings, id })
    if (record && append(record, history.value) === 'saved') {
      return { id }
    }
  }

  /**
   * 把保存回执绑定到已写入的本机记录：一次替换整份快照，写入失败时原快照不变。
   * 非法绑定按写入失败处理，绝不落盘——否则下次读取会因校验失败丢掉整条成绩。
   */
  function attachProvenance(id: string, provenance: ResultProvenance): ProvenanceAttachStatus {
    const history = list()
    if (history.status === 'read-failed') {
      return 'read-failed'
    }
    const existing = history.value.find(record => record.id === id)
    if (!existing || existing.source !== 'v1-local') {
      return 'not-found'
    }
    const next = parseResult({ ...existing, remote: provenance })
    if (!next) {
      return 'write-failed'
    }
    try {
      storage.write(history.value.map(record => record.id === id ? next : record))
    }
    catch {
      return 'write-failed'
    }
    return 'attached'
  }

  function deleteLocalRecord(id: string): HistoryDeleteStatus {
    const history = list()
    if (history.status === 'read-failed') {
      return 'read-failed'
    }
    const next = history.value.filter(record => record.id !== id)
    if (next.length === history.value.length) {
      return 'not-found'
    }

    try {
      storage.write(next)
    }
    catch {
      return 'write-failed'
    }
    for (const listener of [...deletionListeners]) {
      try {
        listener(id)
      }
      catch {
        // 订阅方出错时，其他页面仍需收到已经落盘的删除通知。
      }
    }
    return 'deleted'
  }

  function onDeleted(listener: (id: string) => void): () => void {
    deletionListeners.add(listener)
    return () => {
      deletionListeners.delete(listener)
    }
  }

  return { list, getRecord, saveSuccessfulResult, saveV1Completion, attachProvenance, deleteLocalRecord, onDeleted }
}

/** 读出记录上的持久溯源；旧格式记录与本机未保存的轮次都没有。 */
export function readResultProvenance(record: SpeedHistoryRecord): ResultProvenance | undefined {
  return record.source === 'v1-local' ? record.remote : undefined
}

export function createSpeedHistory(storage: SpeedHistoryStorage, publication?: HistoryPublicationPort, local = createLocalSpeedHistory(storage)) {
  const { getRecord, deleteLocalRecord } = local
  const pendingDeletions = new Set<string>()

  async function getPublication(record: SpeedHistoryRecord): Promise<HistoryRead<HistoryPublication> | { readonly status: 'unassociated' }> {
    if (record.source === 'v1-local') {
      return { status: 'unassociated' }
    }
    try {
      const value = publication ? await publication.read(record) : { status: 'private' } as const
      return { status: 'ready', value }
    }
    catch {
      return { status: 'read-failed' }
    }
  }

  async function deleteRecord(id: string, confirmation: HistoryDeleteConfirmation): Promise<HistoryDeleteStatus> {
    if (pendingDeletions.has(id)) {
      return 'busy'
    }
    if (confirmation !== 'local' && confirmation !== 'withdraw') {
      return 'withdraw-confirmation-required'
    }
    if (!publication) {
      return deleteLocalRecord(id)
    }
    const existing = getRecord(id)
    if (existing.status === 'read-failed') {
      return 'read-failed'
    }
    if (!existing.value) {
      return 'not-found'
    }
    if (existing.value.source === 'v1-local') {
      return confirmation === 'local' ? deleteLocalRecord(id) : 'withdraw-confirmation-required'
    }
    const port = publication
    async function apply(current: HistoryPublication): Promise<HistoryDeleteStatus> {
      if (current.status === 'published') {
        if (confirmation !== 'withdraw') {
          return 'withdraw-confirmation-required'
        }
        if (!port.withdraw) {
          return 'withdraw-confirmation-required'
        }
        try {
          await port.withdraw(id)
        }
        catch {
          return 'withdraw-failed'
        }
      }

      // 等待查状态或撤回期间测速仍可写入，删除时重新读取以保留这些成绩。
      return deleteLocalRecord(id)
    }

    pendingDeletions.add(id)
    try {
      if (port.withDeletionStatus) {
        return await port.withDeletionStatus(existing.value, apply)
      }
      const current = await getPublication(existing.value)
      return current.status === 'ready' ? await apply(current.value) : 'publication-read-failed'
    }
    finally {
      pendingDeletions.delete(id)
    }
  }

  return { ...local, getPublication, deleteRecord }
}
