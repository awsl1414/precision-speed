import type { ScoreCombination } from '../../../modules/ranking/catalog.ts'
import type { ScoreNetworkType } from '../../../modules/ranking/model.ts'
import { DEFAULT_SPEED_TEST_MANIFEST, readEnabledNodes } from '../../../../src/platform/speed-test/manifest.ts'
import { createScoreCatalog } from '../../../modules/ranking/catalog.ts'

interface RateBounds {
  readonly nodeId: string
  readonly methodId: string
  readonly maxDownloadBps: number
  readonly maxUploadBps: number
}

export interface RankingReleaseRegistration {
  readonly revision: string
  readonly kind: 'release' | 'fixture'
  readonly transportManifest: unknown
  readonly activeRateBounds: readonly RateBounds[]
  readonly retiredCombinations: readonly Omit<ScoreCombination, 'acceptsReports'>[]
  readonly deviceModels: readonly string[]
}

export const rankingReleases: readonly RankingReleaseRegistration[] = Object.freeze([Object.freeze({
  revision: 'precision-speed-empty-v1',
  kind: 'release',
  transportManifest: DEFAULT_SPEED_TEST_MANIFEST,
  activeRateBounds: Object.freeze([]),
  retiredCombinations: Object.freeze([]),
  deviceModels: Object.freeze([]),
})])

const profileNetworks = {
  wifi: ['wifi'],
  conservative: ['2g', '3g', '4g', '5g', 'unknown'],
} as const satisfies Record<string, readonly ScoreNetworkType[]>

function pairKey({ nodeId, methodId }: { nodeId: string, methodId: string }): string {
  return JSON.stringify([nodeId, methodId])
}

export function selectRankingRelease(revision: string, releases = rankingReleases) {
  const candidates = releases.filter(entry => entry.revision === revision)
  const [release] = candidates
  if (candidates.length !== 1 || release?.kind !== 'release') {
    throw new Error('SCORE_CATALOG_REVISION 未匹配唯一的发布登记')
  }

  const { transportManifest, activeRateBounds, retiredCombinations, deviceModels } = release
  const bounds = new Map(activeRateBounds.map(entry => [pairKey(entry), entry]))
  if (bounds.size !== activeRateBounds.length) {
    throw new Error('排行发布登记存在重复的速率上限')
  }
  const combinations: ScoreCombination[] = retiredCombinations.map(entry => ({ ...entry, acceptsReports: false }))
  for (const node of readEnabledNodes(transportManifest)) {
    for (const profile of ['wifi', 'conservative'] as const) {
      const method = node.profiles[profile]
      if (!method) {
        continue
      }
      const key = pairKey({ nodeId: node.nodeId, methodId: method.methodId })
      const entry = bounds.get(key)
      if (!entry) {
        throw new Error('已签收的测速口径缺少排行速率上限')
      }
      bounds.delete(key)
      combinations.push({ ...entry, nodeLabel: node.label, acceptsReports: true, networkTypes: profileNetworks[profile] })
    }
  }
  if (bounds.size) {
    throw new Error('排行速率上限包含尚未签收的测速口径')
  }
  return { transportManifest, catalog: createScoreCatalog({ revision, combinations, deviceModels }) }
}

export function buildRankingManifest(release: ReturnType<typeof selectRankingRelease>) {
  return { ...release.transportManifest as object, rankingRevision: release.catalog.revision }
}

export function readRankingReleaseCatalog(manifestJson: string | undefined, select = selectRankingRelease) {
  if (manifestJson) {
    try {
      const manifest = JSON.parse(manifestJson)
      const selected = select(manifest.rankingRevision)
      if (manifest.version === 1 && Array.isArray(manifest.nodes)
        && JSON.stringify(readEnabledNodes(manifest)) === JSON.stringify(readEnabledNodes(selected.transportManifest))) {
        return selected.catalog
      }
    }
    catch {}
  }
}
