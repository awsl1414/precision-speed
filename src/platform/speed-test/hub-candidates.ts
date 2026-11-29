import type { SpeedTestCandidate, SpeedTestDependencies } from '../../features/speed-test/index.ts'
import type { HttpRequestDependencies } from './http-request.ts'
import { rejectedRequest, requestBinary } from './http-request.ts'
import { failRequest, readJson } from './http-response.ts'
import { isRecord, isWechatHttpsOrigin } from './manifest.ts'
import { createHubNodeProfiles } from './transport.ts'

const HUB_STATUSES = [200, 404, 422, 429, 503] as const
const NODE_FIELDS = ['id', 'operator', 'province', 'city', 'ping_url', 'download_url', 'upload_url']
const HUB_ERRORS = { 404: 'not_found', 422: 'invalid_input', 429: 'too_many_requests', 503: 'service_unavailable' } as const
const MAX_BYTES = 16 * 1024

type RequestCandidates = NonNullable<SpeedTestDependencies['fetchCandidates']>

function canonicalOrigin(value: string): string | undefined {
  const origin = value.toLowerCase().replace(/:443$/, '')
  return isWechatHttpsOrigin(origin) ? origin : undefined
}

function nodeOrigin(url: unknown, path: string): string | undefined {
  if (typeof url !== 'string' || !url.endsWith(path)) {
    return
  }
  return canonicalOrigin(url.slice(0, -path.length))
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function displayField(value: unknown): value is string | null {
  return value === null || nonEmpty(value)
}

function readCandidates(data: unknown, deps: HttpRequestDependencies): SpeedTestCandidate[] {
  if (!isRecord(data) || Object.keys(data).length !== 2 || !nonEmpty(data.snapshot_version)
    || !Array.isArray(data.candidates) || data.candidates.length < 1 || data.candidates.length > 3) {
    return failRequest('protocol')
  }
  const ids = new Set<string>()
  const probes = new Set<string>()
  const candidates: SpeedTestCandidate[] = []
  for (const node of data.candidates as unknown[]) {
    if (!isRecord(node)) {
      continue
    }
    const { id, operator, province, city, ping_url, download_url, upload_url } = node
    if (nonEmpty(id)) {
      if (ids.has(id)) {
        return failRequest('protocol')
      }
      ids.add(id)
    }
    const origin = nodeOrigin(ping_url, '/hello')
    if (origin) {
      if (probes.has(origin)) {
        return failRequest('protocol')
      }
      probes.add(origin)
    }
    if (Object.keys(node).length !== NODE_FIELDS.length || !NODE_FIELDS.every(field => field in node)
      || !nonEmpty(id) || !displayField(operator) || !displayField(province) || !displayField(city)
      || !origin || typeof ping_url !== 'string' || typeof download_url !== 'string' || typeof upload_url !== 'string'
      || nodeOrigin(download_url, '/download') !== origin || nodeOrigin(upload_url, '/upload') !== origin) {
      continue
    }
    const label = [city ?? province, operator].filter(nonEmpty).join(' · ') || '第三方测速节点'
    candidates.push({
      nodeId: id,
      label,
      province: null,
      carrier: null,
      profiles: createHubNodeProfiles(deps, id, { ping: ping_url, download: download_url, upload: upload_url }),
    })
  }
  if (!candidates.length) {
    return failRequest('no-node')
  }
  return candidates
}

function retrySeconds(headers: Readonly<Record<string, unknown>>): number | undefined {
  const names = Object.keys(headers).filter(name => name.toLowerCase() === 'retry-after')
  const value = headers[names[0]]
  if (names.length === 1 && typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const seconds = Number(value.trim())
    if (seconds > 0 && Number.isSafeInteger(seconds * 1000)) {
      return seconds
    }
  }
}

export function createHubCandidateSource(deps: HttpRequestDependencies, origin: unknown, app: unknown) {
  const base = typeof origin === 'string' ? canonicalOrigin(origin.replace(/\/$/, '')) : undefined
  const path = base && typeof app === 'string' && app.length <= 63
    && app.trim() === app && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(app)
    ? `${base}/api/v1/apps/${app}/speed-test-candidates`
    : undefined
  let retryAt = 0

  const fetchCandidates: RequestCandidates = (networkType, useIpHint, context) => {
    if (!path) {
      return rejectedRequest('unconfigured')
    }
    if (deps.clock.now() < retryAt) {
      return rejectedRequest('rate-limited')
    }
    return requestBinary(deps, {
      url: `${path}?network_type=${networkType}${useIpHint ? '&use_ip_hint=true' : ''}`,
      method: 'GET',
      timeoutMs: Math.min(2_000, context.timeoutMs),
      policy: { status: HUB_STATUSES, mediaType: 'application/json', maxResponseBytes: MAX_BYTES, allowUnknownLength: true },
    }, (bytes, _, { statusCode, header }) => {
      const data = readJson(bytes)
      if (statusCode === 200) {
        return readCandidates(data, deps)
      }
      const code = HUB_ERRORS[statusCode as keyof typeof HUB_ERRORS]
      if (!isRecord(data) || data.code !== code || typeof data.message !== 'string' || data.details !== null) {
        return failRequest('protocol')
      }
      switch (code) {
        case 'not_found': return failRequest('unconfigured')
        case 'service_unavailable': return failRequest('no-node')
        case 'too_many_requests': {
          const seconds = retrySeconds(header)
          if (seconds !== undefined) {
            retryAt = deps.clock.now() + seconds * 1_000
          }
          return failRequest('rate-limited')
        }
        default: return failRequest('http')
      }
    })
  }
  return { configured: path !== undefined, fetchCandidates }
}
