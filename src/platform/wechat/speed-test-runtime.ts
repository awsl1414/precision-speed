import type { SpeedTestClock } from '../../features/speed-test/index'
import { createSpeedTestHome } from '../../features/speed-test/home/session'
import { createSpeedTest } from '../../features/speed-test/index'
import { createHubCandidateSource } from '../speed-test/hub-candidates'
import { createPublicIpLookup } from '../speed-test/public-ip-lookup'
import { configurePublicIpReader, networkInformation, wechatSpeedTestConnection } from './network'

const clock: SpeedTestClock = {
  now: Date.now,
  calendarNow: Date.now,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
}

let roundSequence = 0
const hub = createHubCandidateSource(
  { clock },
  import.meta.env.VITE_PRECISION_SPEED_HUB_ORIGIN,
  import.meta.env.VITE_PRECISION_SPEED_HUB_APP,
)

export const speedTestHubConfigured = hub.configured
export const speedTestHome = createSpeedTestHome(createSpeedTest({
  clock,
  createRoundId: () => `hub-local-${++roundSequence}`,
  fetchCandidates: hub.fetchCandidates,
  ...wechatSpeedTestConnection,
}))

function readDetailsSource(raw: string | undefined): ReturnType<typeof createPublicIpLookup> {
  if (raw) {
    try {
      const config: unknown = JSON.parse(raw)
      return createPublicIpLookup({ clock }, config)
    }
    catch {
      return undefined
    }
  }
}

const detailsPublicIp = readDetailsSource(import.meta.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP)
if (detailsPublicIp) {
  configurePublicIpReader(detailsPublicIp)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
