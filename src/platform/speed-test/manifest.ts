import type { SpeedTestChannel } from '../../features/speed-test/index.ts'
import { asCarrier, asProvince } from './network-metadata.ts'

export const LIGHT_RESPONSE_LIMIT_BYTES = 4 * 1024
export const VARIABLE_PROTOCOL = 'speedtest-cn-variable-v1'

function variableMethod(profile: 'wifi' | 'conservative', methodId: string) {
  const wifi = profile === 'wifi'
  // 此处的步长和上限属于 v1，核心调整流量档时需要同时登记新的 methodId。
  return Object.freeze({
    methodId,
    protocol: VARIABLE_PROTOCOL,
    profile,
    downloadStepBytes: 64 * 1024,
    uploadStepBytes: 32 * 1024,
    maxDownloadBytes: (wifi ? 8 : 2) * 1024 * 1024,
    maxUploadBytes: (wifi ? 4 : 1) * 1024 * 1024,
    sampling: '延迟三次取中位数，下载与上传各取一个探针和一个正式样本。正式样本以 1250 ms 为目标，取档位内的整步长',
    timing: '从调用到完整响应。吞吐按两个样本的合规字节之和与耗时之和计算',
    byteRules: '下载为未压缩的确长二进制，上传为原始二进制并由服务端完整回执确认有效字节',
  })
}

export const SPEED_TEST_METHODS = Object.freeze({
  wifi: variableMethod('wifi', 'speedtest-cn-variable-wifi-v1'),
  conservative: variableMethod('conservative', 'speedtest-cn-variable-conservative-v1'),
})

type Profile = keyof typeof SPEED_TEST_METHODS
export type SpeedTestMethod = (typeof SPEED_TEST_METHODS)[Profile]
type Province = NonNullable<ReturnType<typeof asProvince>>
type Carrier = NonNullable<ReturnType<typeof asCarrier>>

interface Endpoint {
  readonly path: string
  readonly status: number
  readonly cacheBusterParam?: string
}

interface LightEndpoint extends Endpoint {
  readonly maxResponseBytes: number
}

interface NodeEndpoints {
  readonly ping: LightEndpoint & { readonly body: string }
  readonly download: Endpoint & { readonly mediaType: 'application/octet-stream' }
  readonly upload: LightEndpoint & { readonly receipt: 'size=<N>', readonly lineEnding: 'none' | 'lf' | 'crlf' }
}

interface ValidatedNode {
  readonly nodeId: string
  readonly label: string
  readonly province: Province
  readonly carrier: Carrier
  readonly origin: string
  readonly endpoints: NodeEndpoints
  readonly profiles: Partial<Record<Profile, SpeedTestMethod>>
}

type NodeDefinition = Omit<ValidatedNode, 'profiles'>

export interface SpeedTestQualification {
  readonly revision: string
  readonly node: NodeDefinition
  readonly profile: Profile
}

interface CandidateProfile {
  readonly methodId: string
  readonly channel: SpeedTestChannel
}

export interface HttpSpeedTestCandidate {
  readonly nodeId: string
  readonly label: string
  readonly province: Province
  readonly carrier: Carrier
  readonly profiles: Readonly<Partial<Record<Profile, CandidateProfile>>>
}

export const DEFAULT_SPEED_TEST_MANIFEST = Object.freeze({
  version: 1,
  requestOrigins: Object.freeze([]),
  nodes: Object.freeze([]),
})

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isWechatHttpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const match = /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(value)
  if (!match || match[0] !== value) {
    return false
  }
  const [, host, port] = match
  return host.length <= 253
    && /\.[a-z][a-z0-9-]*$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (port === undefined || (port !== '443' && Number(port) <= 65535))
}

export function isApprovedOrigin(origin: unknown, requestOrigins: unknown): origin is string {
  return isWechatHttpsOrigin(origin)
    && Array.isArray(requestOrigins)
    && requestOrigins.every(isWechatHttpsOrigin)
    && requestOrigins.includes(origin)
}

export function hasEvidence(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function readEndpoint(value: unknown): Endpoint | undefined {
  if (!isRecord(value)) {
    return
  }
  const { path, status, cacheBusterParam } = value
  if (typeof path !== 'string' || !/^\/(?:[\w~-]+(?:\.[\w~-]+)*\/)*[\w~-]+(?:\.[\w~-]+)*$/.test(path)
    || path.trim() !== path
    || typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status >= 300
    || status === 204 || status === 205 || status === 206
    || (cacheBusterParam !== undefined && (
      typeof cacheBusterParam !== 'string' || !/^[a-z_][\w-]{0,31}$/i.test(cacheBusterParam)
      || cacheBusterParam.trim() !== cacheBusterParam || cacheBusterParam.toLowerCase() === 'size'
    ))) {
    return
  }
  return { path, status, cacheBusterParam }
}

function lightLimit(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= LIGHT_RESPONSE_LIMIT_BYTES) {
    return value
  }
}

function readEndpoints(value: unknown): NodeEndpoints | undefined {
  if (!isRecord(value)) {
    return
  }
  const { ping, download, upload } = value
  if (!isRecord(ping) || !isRecord(download) || !isRecord(upload)) {
    return
  }
  const pingEndpoint = readEndpoint(ping)
  const downloadEndpoint = readEndpoint(download)
  const uploadEndpoint = readEndpoint(upload)
  const pingLimit = lightLimit(ping.maxResponseBytes)
  const uploadLimit = lightLimit(upload.maxResponseBytes)
  const { lineEnding } = upload
  if (!pingEndpoint || !downloadEndpoint || !uploadEndpoint || !pingLimit || !uploadLimit
    || new Set([pingEndpoint.path, downloadEndpoint.path, uploadEndpoint.path]).size !== 3
    || typeof ping.body !== 'string' || ping.body.length > pingLimit || !/^[\r\n\x20-\x7E]+$/.test(ping.body)
    || ping.body.includes('<')
    || download.mediaType !== 'application/octet-stream' || upload.receipt !== 'size=<N>'
    || (lineEnding !== 'none' && lineEnding !== 'lf' && lineEnding !== 'crlf')) {
    return
  }
  return {
    ping: { ...pingEndpoint, maxResponseBytes: pingLimit, body: ping.body },
    download: { ...downloadEndpoint, mediaType: download.mediaType },
    upload: { ...uploadEndpoint, maxResponseBytes: uploadLimit, receipt: upload.receipt, lineEnding },
  }
}

function canReadUploadReceipt(endpoints: NodeEndpoints, method: SpeedTestMethod): boolean {
  const endingBytes = { none: 0, lf: 1, crlf: 2 }[endpoints.upload.lineEnding]
  return endpoints.upload.maxResponseBytes >= 'size='.length + String(method.maxUploadBytes).length + endingBytes
}

function supportsProfile(value: unknown, method: SpeedTestMethod, endpoints: NodeEndpoints): boolean {
  if (!isRecord(value) || !isRecord(value.verification)) {
    return false
  }
  return value.methodId === method.methodId
    && value.downloadStepBytes === method.downloadStepBytes
    && value.uploadStepBytes === method.uploadStepBytes
    && value.maxDownloadResponseBytes === method.maxDownloadBytes
    && value.maxUploadRequestBytes === method.maxUploadBytes
    && canReadUploadReceipt(endpoints, method)
    && hasEvidence(value.verification.ios) && hasEvidence(value.verification.android)
}

function readNodeDefinition(value: Record<string, unknown>, requestOrigins: unknown): NodeDefinition | undefined {
  if (value.protocol !== VARIABLE_PROTOCOL || !isApprovedOrigin(value.origin, requestOrigins)
    || !hasEvidence(value.providerNodeId) || !hasEvidence(value.operator)
    || !hasEvidence(value.city) || !hasEvidence(value.approval) || !hasEvidence(value.label)
    || typeof value.nodeId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.nodeId)
    || value.nodeId.trim() !== value.nodeId) {
    return
  }
  const province = asProvince(value.province)
  const carrier = asCarrier(value.carrier)
  const endpoints = readEndpoints(value.endpoints)
  if (!province || !carrier || !endpoints) {
    return
  }
  return { nodeId: value.nodeId, label: value.label, origin: value.origin, carrier, province, endpoints }
}

function readNode(value: Record<string, unknown>, requestOrigins: unknown): ValidatedNode | undefined {
  if (value.enabled !== true || !isRecord(value.profiles)) {
    return
  }
  const node = readNodeDefinition(value, requestOrigins)
  if (!node) {
    return
  }
  const profiles: ValidatedNode['profiles'] = {}
  for (const profile of ['wifi', 'conservative'] as const) {
    const method = SPEED_TEST_METHODS[profile]
    if (supportsProfile(value.profiles[profile], method, node.endpoints)) {
      profiles[profile] = method
    }
  }
  if (!profiles.wifi && !profiles.conservative) {
    return
  }
  return { ...node, profiles }
}

export function readSpeedTestQualification(value: unknown): SpeedTestQualification | undefined {
  if (!isRecord(value) || value.kind !== 'device-qualification' || value.version !== 1
    || typeof value.revision !== 'string' || !/^[\w.-]{1,64}$/.test(value.revision)
    || value.revision.trim() !== value.revision || !hasEvidence(value.domainRegistration)
    || !Array.isArray(value.requestOrigins) || value.requestOrigins.length !== 1
    || !isRecord(value.node) || (value.profile !== 'wifi' && value.profile !== 'conservative')) {
    return
  }
  const node = readNodeDefinition(value.node, value.requestOrigins)
  if (node && canReadUploadReceipt(node.endpoints, SPEED_TEST_METHODS[value.profile])) {
    return { revision: value.revision, node, profile: value.profile }
  }
}

export function readEnabledNodes(manifest: unknown): ValidatedNode[] {
  if (!isRecord(manifest) || manifest.kind === 'device-qualification'
    || manifest.version !== 1 || !Array.isArray(manifest.nodes)) {
    return []
  }
  const entries = new Map<string, ValidatedNode | undefined>()
  for (const value of manifest.nodes) {
    if (isRecord(value) && typeof value.nodeId === 'string') {
      entries.set(value.nodeId, entries.has(value.nodeId) ? undefined : readNode(value, manifest.requestOrigins))
    }
  }
  return [...entries.values()].filter(node => node !== undefined)
}
