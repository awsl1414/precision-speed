import type { ScoreNetworkType, ScorePair } from './model.ts'
import { isId, isPositiveFinite, scoreNetworkTypes } from './model.ts'

export interface ScoreCombination extends ScorePair {
  readonly nodeLabel: string
  readonly acceptsReports: boolean
  readonly networkTypes: readonly ScoreNetworkType[]
  readonly maxDownloadBps: number
  readonly maxUploadBps: number
}

export interface ScoreCatalog {
  readonly revision: string
  getCombination: (pair: ScorePair) => ScoreCombination | undefined
  hasDeviceModel: (model: string) => boolean
}

export function createScoreCatalog({ revision, combinations, deviceModels }: {
  revision: string
  combinations: readonly ScoreCombination[]
  deviceModels: readonly string[]
}): ScoreCatalog {
  if (!isId(revision) || !deviceModels.every(isId)) {
    throw new Error('成绩登记版本或设备型号配置无效')
  }
  const pairs = new Map<string, ScoreCombination>()
  const labels = new Map<string, string>()
  const models = new Set(deviceModels)
  for (const entry of combinations) {
    const key = JSON.stringify([entry.nodeId, entry.methodId])
    const existingLabel = labels.get(entry.nodeId)
    if (!isId(entry.nodeId) || !isId(entry.methodId) || !isId(entry.nodeLabel)
      || (existingLabel !== undefined && existingLabel !== entry.nodeLabel) || pairs.has(key)
      || typeof entry.acceptsReports !== 'boolean' || entry.networkTypes.length === 0 || !entry.networkTypes.every(type => scoreNetworkTypes.includes(type))
      || !isPositiveFinite(entry.maxDownloadBps) || !isPositiveFinite(entry.maxUploadBps)) {
      throw new Error('测速节点与口径组合配置无效')
    }
    labels.set(entry.nodeId, entry.nodeLabel)
    pairs.set(key, Object.freeze({ ...entry, networkTypes: Object.freeze([...entry.networkTypes]) }))
  }
  return Object.freeze({
    revision,
    getCombination: ({ nodeId, methodId }: ScorePair) => pairs.get(JSON.stringify([nodeId, methodId])),
    hasDeviceModel: (model: string) => models.has(model),
  })
}
