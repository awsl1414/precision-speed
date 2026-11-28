import type { PublicIpSource } from '../../features/network-info/index.ts'
import type { HttpRequestDependencies } from './http-request.ts'
import { publicIp } from '../../features/network-info/public-ip.ts'
import { requestBinary } from './http-request.ts'
import { readJson } from './http-response.ts'
import { isRecord, isWechatHttpsOrigin, LIGHT_RESPONSE_LIMIT_BYTES } from './manifest.ts'

function isRecordId(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === value && /^[a-z0-9][\w.-]{0,63}$/i.test(value)
}

export function createPublicIpLookup(deps: HttpRequestDependencies, config: unknown): PublicIpSource | undefined {
  if (!isRecord(config) || config.enabled !== true || config.version !== 1) {
    return
  }
  const { provider, approval, disclosure, domainRegistration, verification, requestOrigins, path } = config
  if (typeof provider !== 'string' || provider.trim() !== provider
    || !/^[a-z0-9\u3400-\u9FFF][\w \u3400-\u9FFF&().·（）-]{0,63}$/i.test(provider)
    || !isRecord(verification) || ![approval, disclosure, domainRegistration, verification.ios, verification.android].every(isRecordId)
    || !Array.isArray(requestOrigins) || requestOrigins.length !== 1
    || typeof path !== 'string' || path.length > 256 || path.trim() !== path
    || !/^\/(?:[\w~-]+(?:\.[\w~-]+)*\/)*[\w~-]+(?:\.[\w~-]+)*$/.test(path)) {
    return
  }
  const [origin] = requestOrigins
  if (!isWechatHttpsOrigin(origin) || origin.includes(':', 'https://'.length)
    || /\.(?:localhost|localdomain|local|internal|lan|home|onion|invalid|test|example)$/.test(origin)) {
    return
  }
  return {
    provider,
    read: () => requestBinary(deps, {
      url: `${origin}${path}`,
      method: 'GET',
      timeoutMs: 1_200,
      policy: {
        status: 200,
        mediaType: 'application/json',
        maxResponseBytes: LIGHT_RESPONSE_LIMIT_BYTES,
      },
    }, (data) => {
      const result = readJson(data)
      return isRecord(result) && !('code' in result) ? publicIp(result.ip) : null
    }),
  }
}
