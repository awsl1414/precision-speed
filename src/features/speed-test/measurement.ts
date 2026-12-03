import type {
  ConnectionType,
  SpeedTestLatencySample,
  SpeedTestStopReason,
  SpeedTestThroughputSample,
} from './contracts.ts'

// 本地清单会话（`session.ts`）的整轮上限，首页不接入该路径。现役 v1 路径的整轮上限由
// `candidate-round-contract.ts` 的 `roundBudgetMs()` 按阶段上限与 Hub 预算推导，不读这个常量。
export const ROUND_LIMIT_MS = 30_000
export const CONNECTION_LIMIT_MS = 1_000
export const PING_LIMIT_MS = 2_500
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

// 正式延迟取三次往返中的最小值：中位数会掺入排队与主线程抖动，最小值才接近链路本身的下界。
// 三次采样之间不做任何重试或替换，取消、超时与失败同样按原样终止本轮。
export function latencyMin(samples: readonly SpeedTestLatencySample[]): number {
  let lowest = Number.POSITIVE_INFINITY
  for (const { elapsedMs } of samples) {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      throw new SpeedTestError('timing')
    }
    lowest = Math.min(lowest, elapsedMs)
  }
  if (!Number.isFinite(lowest)) {
    throw new SpeedTestError('timing')
  }
  return lowest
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
