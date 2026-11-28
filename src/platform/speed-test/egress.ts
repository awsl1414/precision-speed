import type { SpeedTestRequest, SpeedTestRequestContext } from '../../features/speed-test/index.ts'
import type { HttpRequestDependencies } from './http-request.ts'
import { requestBinary } from './http-request.ts'
import { failRequest } from './http-response.ts'
import { hasEvidence, isApprovedOrigin, isRecord, LIGHT_RESPONSE_LIMIT_BYTES } from './manifest.ts'
import { carrierHint, isKnownProxyOrHosting, regionHint } from './network-metadata.ts'
import { publicIp } from './public-ip.ts'

const UNKNOWN_HINT = Object.freeze({ province: null, carrier: null })
const UNKNOWN_EGRESS = Object.freeze({ ip: null, ...UNKNOWN_HINT })
const HEX_DIGITS = '0123456789abcdef'

interface EgressHint {
  readonly province: ReturnType<typeof regionHint>['province']
  readonly carrier: ReturnType<typeof carrierHint>
}

interface Egress extends EgressHint {
  readonly ip: string | null
}

interface UapiEgressAdapter {
  readonly lookupEgress: (context: SpeedTestRequestContext) => SpeedTestRequest<EgressHint>
  readonly lookupPublicIp: (context: SpeedTestRequestContext) => SpeedTestRequest<string | null>
}

export const DEFAULT_UAPI_EGRESS_CONFIG = Object.freeze({ enabled: false })

function readUapiResponse(buffer: ArrayBuffer): Egress {
  let encoded = ''
  for (const byte of new Uint8Array(buffer)) {
    encoded += `%${HEX_DIGITS[byte >> 4]}${HEX_DIGITS[byte & 0x0F]}`
  }
  let value: unknown
  try {
    value = JSON.parse(decodeURIComponent(encoded))
  }
  catch {
    failRequest('protocol')
  }
  if (!isRecord(value) || 'code' in value) {
    failRequest('protocol')
  }
  const ip = publicIp(value.ip)
  if (!ip) {
    return UNKNOWN_EGRESS
  }
  const { mainland, province } = regionHint(value.region)
  if (!mainland || isKnownProxyOrHosting(value)) {
    return { ip, ...UNKNOWN_HINT }
  }
  return { ip, province, carrier: carrierHint(value.isp, value.asn) }
}

function readApprovedOrigin(config: unknown): string | undefined {
  if (!isRecord(config) || config.enabled !== true || !Array.isArray(config.requestOrigins)
    || !hasEvidence(config.approval) || !hasEvidence(config.disclosure)) {
    return
  }
  const origin = config.requestOrigins.find(value => typeof value === 'string' && value.endsWith('//uapis.cn'))
  return isApprovedOrigin(origin, config.requestOrigins) ? origin : undefined
}

export function createUapiEgressAdapter(
  deps: HttpRequestDependencies,
  config: unknown = DEFAULT_UAPI_EGRESS_CONFIG,
): UapiEgressAdapter {
  const origin = readApprovedOrigin(config)

  function lookup<T>(context: SpeedTestRequestContext, select: (result: Egress) => T): SpeedTestRequest<T> {
    if (!origin) {
      return { promise: Promise.resolve(select(UNKNOWN_EGRESS)), abort() {} }
    }
    const request = requestBinary(deps, {
      url: `${origin}/api/v1/network/myip`,
      method: 'GET',
      timeoutMs: Math.min(1_200, context.timeoutMs),
      policy: {
        status: 200,
        mediaType: 'application/json',
        maxResponseBytes: LIGHT_RESPONSE_LIMIT_BYTES,
      },
    }, readUapiResponse)
    return {
      abort: request.abort,
      promise: request.promise.then(select, (reason: unknown) => {
        if (isRecord(reason) && reason.kind === 'aborted') {
          failRequest('aborted')
        }
        return select(UNKNOWN_EGRESS)
      }),
    }
  }

  return {
    lookupEgress: context => lookup(context, ({ province, carrier }) => ({ province, carrier })),
    lookupPublicIp: context => lookup(context, ({ ip }) => ip),
  }
}
