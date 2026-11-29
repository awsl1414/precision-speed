import type { SpeedTestChannel, SpeedTestLatencySample, SpeedTestRequestContext } from '../../features/speed-test/index.ts'
import type { HttpRequestDependencies } from './http-request.ts'
import type { HttpSpeedTestCandidate, SpeedTestMethod, SpeedTestQualification } from './manifest.ts'
import { rejectedRequest, requestBinary } from './http-request.ts'
import { failRequest, readAscii } from './http-response.ts'
import { DEFAULT_SPEED_TEST_MANIFEST, LIGHT_RESPONSE_LIMIT_BYTES, readEnabledNodes, SPEED_TEST_METHODS } from './manifest.ts'

type ValidatedNode = ReturnType<typeof readEnabledNodes>[number]
type Endpoint = ValidatedNode['endpoints'][keyof ValidatedNode['endpoints']]
type BudgetedContext = SpeedTestRequestContext & { readonly remainingBytes?: number }
type SampleLimits = Pick<SpeedTestMethod, 'downloadStepBytes' | 'uploadStepBytes' | 'maxDownloadBytes' | 'maxUploadBytes'>
type TransportDependencies = HttpRequestDependencies & { readonly random?: () => number }

export interface QualificationSample extends SpeedTestLatencySample {
  readonly phase: 'ping' | 'download' | 'upload'
  readonly bytes: number
}

const RECEIPT_ENDING = { none: '', lf: '\n', crlf: '\r\n' } as const

function validSample(bytes: number, step: number, max: number, context: BudgetedContext): boolean {
  const remaining = context.remainingBytes ?? max
  return Number.isSafeInteger(bytes) && bytes >= step && bytes % step === 0 && bytes <= max
    && Number.isSafeInteger(remaining) && bytes <= remaining
}

function uploadPayload(bytes: number): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes)
  const values = new Uint8Array(buffer)
  values.set([0x00, 0x80, 0xFF])
  let state = 0x6D2B79F5
  for (let i = 3; i < bytes; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    values[i] = state & 0xFF
  }
  return buffer
}

function createChannel(
  nodeId: string,
  endpoints: ValidatedNode['endpoints'],
  method: SampleLimits,
  deps: HttpRequestDependencies,
  url: (endpoint: Endpoint, bytes?: number) => string,
  observe?: (sample: QualificationSample) => void,
): SpeedTestChannel {
  return Object.freeze<SpeedTestChannel>({
    id: nodeId,
    ping(context) {
      const { ping } = endpoints
      return requestBinary(deps, {
        url: url(ping),
        method: 'GET',
        timeoutMs: Math.min(2_000, context.timeoutMs),
        policy: {
          status: ping.status,
          mediaType: 'text/plain',
          maxResponseBytes: ping.maxResponseBytes,
          exactBytes: ping.body.length,
        },
      }, (data, elapsedMs) => {
        if (readAscii(data) !== ping.body) {
          failRequest('protocol')
        }
        observe?.({ phase: 'ping', elapsedMs, bytes: data.byteLength })
        return { elapsedMs }
      })
    },
    download(bytes: number, context: BudgetedContext) {
      if (!validSample(bytes, method.downloadStepBytes, method.maxDownloadBytes, context)) {
        return rejectedRequest('protocol')
      }
      const { download } = endpoints
      return requestBinary(deps, {
        url: url(download, bytes),
        method: 'GET',
        timeoutMs: Math.min(8_000, context.timeoutMs),
        policy: {
          status: download.status,
          mediaType: download.mediaType,
          maxResponseBytes: method.maxDownloadBytes,
          exactBytes: bytes,
        },
      }, (data, elapsedMs) => {
        observe?.({ phase: 'download', elapsedMs, bytes: data.byteLength })
        return { elapsedMs, bytes: data.byteLength }
      })
    },
    upload(bytes: number, context: BudgetedContext) {
      if (!validSample(bytes, method.uploadStepBytes, method.maxUploadBytes, context)) {
        return rejectedRequest('protocol')
      }
      const { upload } = endpoints
      const receipt = `size=${bytes}${RECEIPT_ENDING[upload.lineEnding]}`
      return requestBinary(deps, {
        url: url(upload),
        method: 'POST',
        data: uploadPayload(bytes),
        timeoutMs: Math.min(8_000, context.timeoutMs),
        policy: {
          status: upload.status,
          mediaType: 'text/plain',
          maxResponseBytes: upload.maxResponseBytes,
          exactBytes: receipt.length,
        },
      }, (data, elapsedMs) => {
        if (readAscii(data) !== receipt) {
          failRequest('protocol')
        }
        observe?.({ phase: 'upload', elapsedMs, bytes })
        return { elapsedMs, bytes }
      })
    },
  })
}

const HUB_ENDPOINTS = {
  ping: { path: '/hello', status: 200, maxResponseBytes: LIGHT_RESPONSE_LIMIT_BYTES, body: 'hello\n' },
  download: { path: '/download', status: 200, mediaType: 'application/octet-stream' },
  upload: { path: '/upload', status: 201, maxResponseBytes: LIGHT_RESPONSE_LIMIT_BYTES, receipt: 'size=<N>', lineEnding: 'lf' },
} as const

export function createHubNodeProfiles(
  deps: HttpRequestDependencies,
  nodeId: string,
  urls: Readonly<Record<keyof typeof HUB_ENDPOINTS, string>>,
) {
  const endpoints = new Map<Endpoint, string>([
    [HUB_ENDPOINTS.ping, urls.ping],
    [HUB_ENDPOINTS.download, urls.download],
    [HUB_ENDPOINTS.upload, urls.upload],
  ])
  const url = (endpoint: Endpoint, bytes?: number) => {
    const base = endpoints.get(endpoint)
    if (!base) {
      failRequest('protocol')
    }
    return bytes === undefined ? base : `${base}?size=${bytes}`
  }
  const profile = (method: SpeedTestMethod) => ({
    methodId: method.methodId,
    channel: createChannel(nodeId, HUB_ENDPOINTS, method, deps, url),
  })
  return { wifi: profile(SPEED_TEST_METHODS.wifi), conservative: profile(SPEED_TEST_METHODS.conservative) }
}

function createLegacyChannel(
  { nodeId, origin, endpoints }: Pick<ValidatedNode, 'nodeId' | 'origin' | 'endpoints'>,
  method: SampleLimits,
  deps: HttpRequestDependencies,
  nonce: () => string,
  observe?: (sample: QualificationSample) => void,
) {
  function url(endpoint: Endpoint, bytes?: number): string {
    const params: string[] = []
    if (bytes !== undefined) {
      params.push(`size=${bytes}`)
    }
    if (endpoint.cacheBusterParam) {
      params.push(`${endpoint.cacheBusterParam}=${nonce()}`)
    }
    return `${origin}${endpoint.path}${params.length ? `?${params.join('&')}` : ''}`
  }
  return createChannel(nodeId, endpoints, method, deps, url, observe)
}

function createNonce(random: () => number) {
  let counter = 0
  return () => {
    const value = Math.floor(random() * 0x100000000).toString(36)
    counter += 1
    return `${value}.${counter.toString(36)}`
  }
}

export function createHttpSpeedTestTransport(
  deps: TransportDependencies,
  manifest: unknown = DEFAULT_SPEED_TEST_MANIFEST,
): { readonly readCandidates: () => readonly HttpSpeedTestCandidate[] } {
  const nonce = createNonce(deps.random ?? Math.random)
  const candidates = Object.freeze(readEnabledNodes(manifest).map((node) => {
    const { nodeId, label, province, carrier } = node
    const profiles: HttpSpeedTestCandidate['profiles'] = Object.freeze({
      ...(node.profiles.wifi && {
        wifi: Object.freeze({
          methodId: node.profiles.wifi.methodId,
          channel: createLegacyChannel(node, node.profiles.wifi, deps, nonce),
        }),
      }),
      ...(node.profiles.conservative && {
        conservative: Object.freeze({
          methodId: node.profiles.conservative.methodId,
          channel: createLegacyChannel(node, node.profiles.conservative, deps, nonce),
        }),
      }),
    })
    return Object.freeze({ nodeId, label, province, carrier, profiles })
  }))
  return { readCandidates: () => candidates }
}

export function createQualificationTransport(
  deps: TransportDependencies,
  { node, profile }: SpeedTestQualification,
  observe: (sample: QualificationSample) => void,
) {
  const nonce = createNonce(deps.random ?? Math.random)
  const method = SPEED_TEST_METHODS[profile]
  const { nodeId, label, province, carrier } = node
  const candidates: readonly HttpSpeedTestCandidate[] = [{
    nodeId,
    label,
    province,
    carrier,
    profiles: {
      [profile]: { methodId: method.methodId, channel: createLegacyChannel(node, method, deps, nonce, observe) },
    },
  }]
  const smallSamples = createLegacyChannel(node, {
    downloadStepBytes: 1024,
    uploadStepBytes: 1024,
    maxDownloadBytes: 2048,
    maxUploadBytes: 1024,
  }, deps, nonce, observe)
  return { readCandidates: () => candidates, smallSamples }
}
