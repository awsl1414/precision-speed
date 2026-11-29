import type {
  ConnectionType,
  SpeedTestLatencySample,
  SpeedTestStopReason,
  SpeedTestThroughputSample,
} from './contracts.ts'

export const ROUND_LIMIT_MS = 30_000
export const CONNECTION_LIMIT_MS = 1_000
export const PING_LIMIT_MS = 2_000
export const PROBE_LIMIT_MS = 3_000
export const FORMAL_SAMPLE_LIMIT_MS = 8_000
export const DOWNLOAD_PROBE_BYTES = 64 * 1024
export const UPLOAD_PROBE_BYTES = 32 * 1024
const TARGET_SAMPLE_MS = 1250
const MEBIBYTE = 1024 * 1024

export class SpeedTestError extends Error {
  readonly kind: SpeedTestStopReason

  constructor(kind: SpeedTestStopReason) {
    super(kind)
    this.kind = kind
  }
}

export function failureReason(error: unknown, fallback: SpeedTestStopReason): SpeedTestStopReason {
  if (error instanceof SpeedTestError) {
    return error.kind
  }
  if (typeof error === 'object' && error !== null && 'kind' in error) {
    switch (error.kind) {
      case 'timeout':
      case 'aborted':
      case 'network':
      case 'http':
      case 'protocol':
      case 'unconfigured':
      case 'rate-limited':
      case 'no-node':
        return error.kind
    }
  }
  return fallback
}

export function getSpeedTestTrafficLimits(connection: ConnectionType): {
  readonly downloadBytes: number
  readonly uploadBytes: number
} {
  const wifi = connection === 'wifi'
  return {
    downloadBytes: DOWNLOAD_PROBE_BYTES + (wifi ? 8 : 2) * MEBIBYTE,
    uploadBytes: UPLOAD_PROBE_BYTES + (wifi ? 4 : 1) * MEBIBYTE,
  }
}

export function latencyMedian(samples: readonly SpeedTestLatencySample[]): number {
  const elapsed = samples.map(({ elapsedMs }) => {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      throw new SpeedTestError('timing')
    }
    return elapsedMs
  }).sort((a, b) => a - b)
  const middle = Math.floor(elapsed.length / 2)
  return elapsed.length % 2 === 0
    ? elapsed[middle - 1] / 2 + elapsed[middle] / 2
    : elapsed[middle]
}

export function formalSampleBytes(probe: SpeedTestThroughputSample, limit: number): number {
  const { bytes, elapsedMs } = probe
  const steps = Math.floor(TARGET_SAMPLE_MS / elapsedMs)
  return Math.min(limit, Math.max(1, steps) * bytes)
}

export function throughputMbps(samples: readonly SpeedTestThroughputSample[]): number {
  let bytes = 0
  let elapsedMs = 0
  for (const sample of samples) {
    if (!Number.isFinite(sample.elapsedMs) || sample.elapsedMs <= 0) {
      throw new SpeedTestError('timing')
    }
    bytes += sample.bytes
    elapsedMs += sample.elapsedMs
  }
  const mbps = bytes * 8 / elapsedMs / 1000
  if (!(mbps > 0 && Number.isFinite(mbps))) {
    throw new SpeedTestError('timing')
  }
  return mbps
}

export function throughputSampleMbps(sample: SpeedTestThroughputSample, expectedBytes: number): number {
  if (sample.bytes !== expectedBytes) {
    throw new SpeedTestError('protocol')
  }
  return throughputMbps([sample])
}
