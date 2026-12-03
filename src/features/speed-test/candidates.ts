import type {
  EgressHint,
  MainlandProvinceCode,
  SpeedTestCandidate,
  SpeedTestCandidateProfile,
  SpeedTestNetworkType,
  SpeedTestTrafficProfile,
} from './contracts.ts'

// 每条陆地省界只登记一次，查询时双向匹配。
const MAINLAND_PROVINCE_BORDERS_V1: Record<MainlandProvinceCode, readonly MainlandProvinceCode[]> = {
  11: ['12', '13'],
  12: ['13'],
  13: ['14', '15', '21', '37', '41'],
  14: ['15', '41', '61'],
  15: ['21', '22', '23', '61', '62', '64'],
  21: ['22'],
  22: ['23'],
  23: [],
  31: ['32', '33'],
  32: ['33', '34', '37'],
  33: ['34', '35', '36'],
  34: ['36', '37', '41', '42'],
  35: ['36', '44'],
  36: ['42', '43', '44'],
  37: ['41'],
  41: ['42', '61'],
  42: ['43', '50', '61'],
  43: ['44', '45', '50', '52'],
  44: ['45'],
  45: ['52', '53'],
  46: [],
  50: ['51', '52', '61'],
  51: ['52', '53', '54', '61', '62', '63'],
  52: ['53'],
  53: ['54'],
  54: ['63', '65'],
  61: ['62', '64'],
  62: ['63', '64', '65'],
  63: ['65'],
  64: [],
  65: [],
}

type ApplicableCandidate = Omit<SpeedTestCandidate, 'profiles'> & SpeedTestCandidateProfile
export type RankedCandidate = ApplicableCandidate & { readonly priority: number }

const MAX_CANDIDATES = 4

export function snapshotCandidates(candidates: readonly SpeedTestCandidate[]): SpeedTestCandidate[] {
  return candidates.map((candidate) => {
    const profiles = { ...candidate.profiles }
    if (profiles.wifi) {
      profiles.wifi = { ...profiles.wifi }
    }
    if (profiles.conservative) {
      profiles.conservative = { ...profiles.conservative }
    }
    return { ...candidate, profiles }
  })
}

export function applicableCandidates(
  candidates: readonly SpeedTestCandidate[],
  networkType: SpeedTestNetworkType,
): ApplicableCandidate[] {
  const trafficProfile: SpeedTestTrafficProfile = networkType === 'wifi' ? 'wifi' : 'conservative'
  const applicable: ApplicableCandidate[] = []
  const seen = new Set<string>()
  for (const { nodeId, label, province, carrier, profiles } of candidates) {
    const profile = profiles[trafficProfile]
    if (profile && !seen.has(nodeId)) {
      seen.add(nodeId)
      applicable.push({ nodeId, label, province, carrier, ...profile })
    }
  }
  return applicable
}

function provincePriority(province: MainlandProvinceCode | null, origin: MainlandProvinceCode | null): number {
  if (!origin || province === origin) {
    return 0
  }
  if (province && (MAINLAND_PROVINCE_BORDERS_V1[origin].includes(province)
    || MAINLAND_PROVINCE_BORDERS_V1[province].includes(origin))) {
    return 1
  }
  return 2
}

export function compareNodeIds(left: string, right: string): number {
  if (left === right) {
    return 0
  }
  return left < right ? -1 : 1
}

export function rankCandidates(candidates: readonly ApplicableCandidate[], hint: EgressHint): RankedCandidate[] {
  const ranked = candidates.map((candidate, index) => ({
    candidate,
    index,
    priority: 2 * provincePriority(candidate.province, hint.province)
      + Number(hint.carrier !== null && candidate.carrier !== hint.carrier),
  })).sort((a, b) => a.priority - b.priority || a.index - b.index || compareNodeIds(a.candidate.nodeId, b.candidate.nodeId))

  const selected = ranked.slice(0, MAX_CANDIDATES)
  // 下标 2 与 `MAX_CANDIDATES = 4` 绑定：前三个同一优先级时，把第四席换成本组之外的最优组，
  // 免得四条探测全落在同一组。改 `MAX_CANDIDATES` 必须同时核对这个下标和上面的长度判据。
  // 这是本地清单的批次上限，与 Hub 批次的 `MAX_BATCH_CANDIDATES` 无关。
  if (selected.length === MAX_CANDIDATES && selected[2].priority === selected[0].priority) {
    const nextGroup = ranked.find(entry => entry.priority > selected[0].priority)
    if (nextGroup) {
      selected[3] = nextGroup
    }
  }
  return selected.map(({ candidate, priority }) => ({ ...candidate, priority }))
}
