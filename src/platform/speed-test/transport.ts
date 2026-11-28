import type { SpeedTestChannel, SpeedTestRequestContext } from '../../features/speed-test/index.ts'
import type { HttpRequestDependencies } from './http-request.ts'
import type { HttpSpeedTestCandidate, SpeedTestMethod } from './manifest.ts'
import { rejectedRequest, requestBinary } from './http-request.ts'
import { failRequest, readAscii } from './http-response.ts'
import { DEFAULT_SPEED_TEST_MANIFEST, readEnabledNodes } from './manifest.ts'

type ValidatedNode = ReturnType<typeof readEnabledNodes>[number]
type Endpoint = ValidatedNode['endpoints'][keyof ValidatedNode['endpoints']]
type BudgetedContext = SpeedTestRequestContext & { readonly remainingBytes?: number }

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
  { nodeId, origin, endpoints }: ValidatedNode,
  method: SpeedTestMethod,
  deps: HttpRequestDependencies,
  nonce: () => string,
): SpeedTestChannel {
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
      }, (data, elapsedMs) => ({ elapsedMs, bytes: data.byteLength }))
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
        return { elapsedMs, bytes }
      })
    },
  })
}

export function createHttpSpeedTestTransport(
  deps: HttpRequestDependencies & { readonly random?: () => number },
  manifest: unknown = DEFAULT_SPEED_TEST_MANIFEST,
): { readonly readCandidates: () => readonly HttpSpeedTestCandidate[] } {
  const random = deps.random ?? Math.random
  let counter = 0
  const nonce = () => {
    const value = Math.floor(random() * 0x100000000).toString(36)
    counter += 1
    return `${value}.${counter.toString(36)}`
  }
  const candidates = Object.freeze(readEnabledNodes(manifest).map((node) => {
    const { nodeId, label, province, carrier } = node
    const profiles: HttpSpeedTestCandidate['profiles'] = Object.freeze({
      ...(node.profiles.wifi && {
        wifi: Object.freeze({
          methodId: node.profiles.wifi.methodId,
          channel: createChannel(node, node.profiles.wifi, deps, nonce),
        }),
      }),
      ...(node.profiles.conservative && {
        conservative: Object.freeze({
          methodId: node.profiles.conservative.methodId,
          channel: createChannel(node, node.profiles.conservative, deps, nonce),
        }),
      }),
    })
    return Object.freeze({ nodeId, label, province, carrier, profiles })
  }))
  return { readCandidates: () => candidates }
}
