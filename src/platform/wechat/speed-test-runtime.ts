import type { SpeedTestClock } from '../../features/speed-test/index'
import { speedHistory } from '../../features/history/runtime'
import { createSpeedTestHome } from '../../features/speed-test/home/session'
import { createSpeedTest } from '../../features/speed-test/index'
import { createHttpSpeedTestTransport, createUapiEgressAdapter } from '../speed-test/index'
import { readConnection, subscribeConnection } from './network'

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

function createRoundId(): string {
  const id = prefetchedRoundId
  prefetchedRoundId = undefined
  prefetchRoundId()
  return id ?? `local-${idPrefix}-${++roundSequence}`
}

prefetchRoundId()

function readReleaseJson(raw: string | undefined): unknown {
  if (raw) {
    try {
      return JSON.parse(raw)
    }
    catch {}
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

const { readCandidates } = createHttpSpeedTestTransport(
  { clock },
  readReleaseJson(import.meta.env.VITE_PRECISION_SPEED_TEST_MANIFEST),
)
const { lookupEgress } = createUapiEgressAdapter(
  { clock },
  readReleaseJson(import.meta.env.VITE_PRECISION_SPEED_TEST_EGRESS),
)

export const speedTestHome = createSpeedTestHome(createSpeedTest({
  clock,
  createRoundId,
  readCandidates,
  lookupEgress,
  readConnection,
  subscribeConnection,
}), speedHistory)
