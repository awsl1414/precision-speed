import type { SpeedTestClock } from '../../features/speed-test/index'
import type { QualificationEvidence, QualificationSample } from '../speed-test/index'
import { speedHistory } from '../../features/history/runtime'
import { createSpeedTestHome } from '../../features/speed-test/home/session'
import { createSpeedTest } from '../../features/speed-test/index'
import {
  createHttpSpeedTestTransport,
  createQualificationHome,
  createQualificationTransport,
  createUapiEgressAdapter,
  readSpeedTestQualification,
} from '../speed-test/index'
import { createPublicIpLookup } from '../speed-test/public-ip-lookup'
import { configurePublicIpReader, networkInformation, readConnection, subscribeConnection } from './network'

const OFFICIAL_APP_ID = 'wx4019422773c0513e'
const idPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let roundSequence = 0
let prefetchedRoundId: string | undefined
let fetchingRoundId = false

function encodeRoundId(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  let encoded = ''
  let bits = 0
  let chunk = 0
  for (const byte of bytes) {
    chunk = (chunk << 8) | byte
    bits += 8
    while (bits >= 6) {
      bits -= 6
      encoded += alphabet.charAt((chunk >> bits) & 63)
    }
  }
  return encoded + alphabet.charAt((chunk << (6 - bits)) & 63)
}

function prefetchRoundId() {
  if (fetchingRoundId || typeof wx.getRandomValues !== 'function') {
    return
  }

  fetchingRoundId = true
  try {
    wx.getRandomValues({
      length: 16,
      success({ randomValues }) {
        if (randomValues.byteLength === 16) {
          prefetchedRoundId = encodeRoundId(new Uint8Array(randomValues))
        }
      },
      complete() {
        fetchingRoundId = false
      },
    })
  }
  catch {
    fetchingRoundId = false
  }
}

function createLocalRoundId(): string {
  return `local-${idPrefix}-${++roundSequence}`
}

function createRoundId(): string {
  const id = prefetchedRoundId
  prefetchedRoundId = undefined
  prefetchRoundId()
  return id ?? createLocalRoundId()
}

function readBuildJson(raw: string | undefined): unknown {
  if (raw) {
    try {
      return JSON.parse(raw)
    }
    catch {}
  }
}

function readMiniProgramAccount() {
  try {
    return wx.getAccountInfoSync?.().miniProgram
  }
  catch {}
}

function reportQualificationEvidence(evidence: QualificationEvidence) {
  const title = evidence.phase === 'round'
    ? '已复制全轮记录'
    : evidence.outcome.status === 'samples-verified'
      ? '小样本通过，可开始全轮'
      : '小样本未通过'
  const toast = (message: string) => wx.showToast?.({ title: message, icon: 'none' })
  const copyFailed = () => toast(evidence.outcome.status === 'samples-verified'
    ? '小样本通过，复制失败'
    : '验收记录复制失败')
  try {
    wx.setClipboardData({
      data: JSON.stringify(evidence),
      success: () => toast(title),
      fail: copyFailed,
    })
  }
  catch {
    copyFailed()
  }
}

const clock: SpeedTestClock = {
  now: Date.now,
  calendarNow: Date.now,
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
}

const qualificationInput = import.meta.env.VITE_PRECISION_SPEED_TEST_QUALIFICATION
const account = qualificationInput ? readMiniProgramAccount() : undefined
const useRelease = !qualificationInput || account?.envVersion === 'release'
const qualification = account?.envVersion === 'trial' && account.appId === OFFICIAL_APP_ID
  ? readSpeedTestQualification(readBuildJson(qualificationInput))
  : undefined

const samples: QualificationSample[] = []
const qualificationTransport = qualification
  ? createQualificationTransport({ clock }, qualification, sample => samples.push(sample))
  : undefined
const { readCandidates } = qualificationTransport ?? createHttpSpeedTestTransport(
  { clock },
  useRelease ? readBuildJson(import.meta.env.VITE_PRECISION_SPEED_TEST_MANIFEST) : undefined,
)
const lookupEgress = useRelease
  ? createUapiEgressAdapter({ clock }, readBuildJson(import.meta.env.VITE_PRECISION_SPEED_TEST_EGRESS)).lookupEgress
  : undefined
if (useRelease) {
  prefetchRoundId()
}

const home = createSpeedTestHome(createSpeedTest({
  clock,
  createRoundId: useRelease ? createRoundId : createLocalRoundId,
  readCandidates,
  lookupEgress,
  readConnection,
  subscribeConnection,
}), speedHistory)

export const speedTestHome = qualification && qualificationTransport
  ? createQualificationHome(home, {
      clock,
      createRoundId: createLocalRoundId,
      readConnection,
      subscribeConnection,
      report: reportQualificationEvidence,
    }, qualification, qualificationTransport.smallSamples, samples)
  : home

const detailsPublicIp = useRelease
  ? createPublicIpLookup({ clock }, readBuildJson(import.meta.env.VITE_PRECISION_NETWORK_INFO_PUBLIC_IP))
  : undefined
if (detailsPublicIp) {
  configurePublicIpReader(detailsPublicIp)
  speedTestHome.subscribe(({ state }) => networkInformation.setSpeedTestActive(state.status === 'running'))
}
