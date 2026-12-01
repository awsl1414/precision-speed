import type { SpeedTestNetworkType, SpeedTestResult } from '../speed-test/index.ts'

export const HISTORY_LIMIT = 100

interface HistoryMeasurementMetadata {
  readonly nodeId?: string
  readonly nodeLabel?: string
  readonly methodId?: string
}

type LegacyHistoryRecord = Omit<SpeedTestResult, keyof HistoryMeasurementMetadata> & HistoryMeasurementMetadata & { readonly source?: undefined }
export type V1LocalRecord = Omit<SpeedTestResult, 'id' | 'channelId' | keyof HistoryMeasurementMetadata> & {
  readonly source: 'v1-local'
  readonly nodeId: string
  readonly nodeLabel: string
  readonly channelId?: never
  readonly methodId?: never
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

function isMetric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseResult(input: unknown): SpeedHistoryRecord | null {
  if (typeof input !== 'object' || input === null) {
    return null
  }

  const { id, channelId, completedAt, networkType, latencyMs, downloadMbps, uploadMbps, nodeId, nodeLabel, methodId, source }
    = input as Partial<SpeedHistoryRecord>
  if (typeof id !== 'string' || !id.trim()
    || !isMetric(completedAt) || completedAt > 8.64e15
    || !networkType || !networkTypes.has(networkType)
    || !isMetric(latencyMs) || !isMetric(downloadMbps) || !isMetric(uploadMbps)) {
    return null
  }
  const readings = { id, completedAt, networkType, latencyMs, downloadMbps, uploadMbps }
  if (source === 'v1-local') {
    return id.startsWith('local-v1-') && typeof nodeId === 'string' && nodeId.length > 0 && typeof nodeLabel === 'string'
      ? { ...readings, source, nodeId, nodeLabel }
      : null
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

  return { list, getRecord, saveSuccessfulResult, saveV1Completion, deleteLocalRecord, onDeleted }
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
