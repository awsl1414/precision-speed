import type { CandidateBudget, CandidateDownload, CandidateEndpoint, DownloadSource, DownloadSourceKind, RoundCandidate } from '../../features/speed-test/candidate-round-contract.ts'
import { MAX_BATCH_CANDIDATES } from '../../features/speed-test/candidate-round-contract.ts'

export const CANDIDATE_BODY_MAX_BYTES = 32 * 1024

// 预算由 Hub 按 settings.products.precision_speed.budget 下发，客户端不写死这组值，只校验它落在宿主能观测的范围内：
// - 时间上界 60_000ms：wx.request 单次请求的 timeout 默认上限为 60 秒，更长的窗口无法在一次
//   请求内观测完；超出的值按整条候选拒绝，不截断成上界。
// - 字节上界取契约 1.8 声明的合计预算上限（11,000,000,000 B，即下载 10 GB + 上传 1 GB）。
//   这不是前端执行的上限：执行只看候选下发的 `budget`；它只是解析时的安全边界，防止异常发布
//   把派生速率推出可精确表示的范围。低于契约默认值会让合法发布被整条拒绝。
export const CANDIDATE_BUDGET_MAX_MS = 60_000
export const CANDIDATE_BUDGET_MAX_BYTES = 11_000_000_000

const TOKEN = /^[\w.-]{1,128}$/
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ENDPOINT = /^(https|wss):\/\/([a-z0-9.-]+)(?::(\d+))?(?:\/(?:[\w.~!$&'()*+,;=:@/-]|%[\da-f]{2})*)?$/i

type Scheme = 'https' | 'wss'

export interface CandidateDtoV1 {
  readonly snapshotVersion: string
  readonly asOfMs: number
  readonly expiresAtMs: number
  readonly download: DownloadSource
  readonly candidates: readonly RoundCandidate[]
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) {
    return false
  }
  const characters = [...value]
  return characters.length <= 80 && characters.every((character) => {
    const code = character.charCodeAt(0)
    return code >= 32 && (code < 127 || code > 159)
  })
}

function nullableText(value: unknown): value is string | null {
  return value === null || text(value)
}

function token(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.exec(value)?.[0] === value
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function endpoint(url: unknown, scheme: Scheme): CandidateEndpoint | undefined {
  if (typeof url !== 'string' || url.length > 2048) {
    return
  }
  const match = ENDPOINT.exec(url)
  if (!match || match[0] !== url || match[1].toLowerCase() !== scheme) {
    return
  }
  const hostname = match[2].toLowerCase()
  const labels = hostname.split('.')
  const lastLabel = labels[labels.length - 1]
  const explicitPort = match[3] === undefined ? null : Number(match[3])
  if (hostname.length > 253 || labels.length < 2 || !labels.every(label => DNS_LABEL.test(label))
    || /^(?:\d+|0x[0-9a-f]*)$/.test(lastLabel)
    || (explicitPort !== null && !integer(explicitPort, 1, 65535))) {
    return
  }
  return { url, hostname, explicitPort, effectivePort: explicitPort ?? 443 }
}

function budget(value: unknown): CandidateBudget | undefined {
  if (!record(value)) {
    return
  }
  const { selectionMaxMs, selectionMaxRequests, downloadMaxMs, uploadMaxMs, downloadMaxBytes, uploadMaxBytes, totalMaxBytes } = value
  if (!integer(selectionMaxMs, 1, 2000) || selectionMaxRequests !== 1
    || !integer(downloadMaxMs, 1, CANDIDATE_BUDGET_MAX_MS) || !integer(uploadMaxMs, 1, CANDIDATE_BUDGET_MAX_MS)
    || !integer(totalMaxBytes, 1, CANDIDATE_BUDGET_MAX_BYTES)
    || !integer(downloadMaxBytes, 1, totalMaxBytes) || !integer(uploadMaxBytes, 1, totalMaxBytes)) {
    return
  }
  return { selectionMaxMs, selectionMaxRequests, downloadMaxMs, uploadMaxMs, downloadMaxBytes, uploadMaxBytes, totalMaxBytes }
}

type ThroughputEndpoint = Pick<RoundCandidate, 'upload'>

// 批次级下载源：与 `candidates` 同级的一个来源标签，直链模式下另带一个精确文件地址。
// - `source` 必填且只能是 `direct` / `node`，它决定客户端走哪条协议。
// - `direct` 必须带 `url`：https 绝对地址、无 query、无 fragment、有文件路径。直链本身是稳定
//   资源，带查询串或片段说明它不是预期的那份文件，而客户端只按收到的 URL 下载，无法在运行时
//   校验目标。裸 origin 或根路径不构成一次下载。
// - `node` **不得**带 `url`：地址在每条候选的 `downloadUrl`，下行与上行必须落在同一节点，
//   成绩才归得到正确的主机。发布方两种都给会让客户端面对两条路径，整批拒绝。
// 除 `url` 与 `source` 外夹带其它键同样整批拒绝。
// 这里不复用 `CandidateEndpoint` 的同源规则：直链与节点本来就不是同一台主机。
const DOWNLOAD_SOURCE_KINDS: readonly DownloadSourceKind[] = ['direct', 'node']

function downloadSource(value: unknown): DownloadSource | undefined {
  if (!record(value) || Object.keys(value).some(name => name !== 'url' && name !== 'source')) {
    return
  }
  const kind = value.source
  if (typeof kind !== 'string' || !DOWNLOAD_SOURCE_KINDS.includes(kind as DownloadSourceKind)) {
    return
  }
  if (kind === 'node') {
    // 节点模式的地址逐条候选给出，响应级不得再发一份。
    return value.url === undefined ? { source: 'node' } : undefined
  }
  const parsed = endpoint(value.url, 'https')
  return parsed && /^https:\/\/[^/]+\/.+/i.test(parsed.url)
    ? { ...parsed, source: 'direct' }
    : undefined
}

// 节点模式下一条候选自己的下行地址。只有 `source: node` 时允许出现：
// 直链模式整轮量同一个部署方地址，候选带地址会让客户端面对两条路径。
function candidateDownload(value: unknown, kind: DownloadSourceKind): CandidateDownload | undefined {
  if (value === undefined) {
    return undefined
  }
  if (kind !== 'node') {
    return undefined
  }
  const parsed = endpoint(value, 'https')
  return parsed && /^https:\/\/[^/]+\/.+/i.test(parsed.url)
    ? { ...parsed, source: 'node' }
    : undefined
}

// 返回 undefined 表示候选没有声明上传端点（该候选不具备可测吞吐方向，授权层会拒绝它）；
// 返回 null 表示给出端点但不合法或与 socket 不同主机，整条候选应拒绝。
// 下载端点不在候选上，它由批次级 `download` 给出。
function readThroughput(uploadUrl: unknown, hostname: string): ThroughputEndpoint | null | undefined {
  if (uploadUrl === undefined) {
    return { upload: undefined }
  }
  const upload = endpoint(uploadUrl, 'https')
  if (!upload || upload.hostname !== hostname) {
    return null
  }
  return { upload }
}

function readNode(node: unknown, batchExpiresAtMs: number, downloadKind: DownloadSourceKind): RoundCandidate | undefined {
  if (!record(node)) {
    return
  }
  const { id, label, operator, province, city, adapterId, expiresAtMs, socketUrl, control, uploadUrl, downloadUrl } = node
  if (!token(id) || !text(label) || !nullableText(operator) || !nullableText(province) || !nullableText(city)
    || !token(adapterId) || !integer(expiresAtMs, batchExpiresAtMs) || !record(control)) {
    return
  }
  const socket = endpoint(socketUrl, 'wss')
  const limits = budget(node.budget)
  if (!socket || !limits) {
    return
  }
  // 节点模式下每条候选必须带自己的下行地址：下行与上行落在同一节点，成绩才归得到正确的主机。
  // 直链模式下候选不得带地址——两种模式各只有一条路径，给两个地址等于让客户端选。
  const download = candidateDownload(downloadUrl, downloadKind)
  if (downloadKind === 'node' ? !download : downloadUrl !== undefined) {
    return
  }
  // 上传端点必须与 socket 完全同主机：只声明一侧或换了主机说明发布方没有完整能力，
  // 客户端不接受半套端点，避免一条方向有事实、另一条靠猜。
  const throughput = readThroughput(uploadUrl, socket.hostname)
  if (throughput === null) {
    return
  }
  const common = {
    id,
    label,
    operator,
    province,
    city,
    adapterId,
    socket,
    ...throughput,
    ...(download ? { download } : {}),
    budget: limits,
  }
  if (control.kind === 'https-request') {
    const https = endpoint(control.url, 'https')
    if (https?.hostname === socket.hostname) {
      return { ...common, control: { kind: 'https-request', endpoint: https } }
    }
  }
  else if (control.kind === 'socket' && !('url' in control)) {
    return { ...common, control: { kind: 'socket' } }
  }
}

export function readCandidateJson(body: ArrayBuffer): unknown {
  if (body.byteLength > CANDIDATE_BODY_MAX_BYTES) {
    return
  }
  try {
    let encoded = ''
    const hex = '0123456789abcdef'
    for (const byte of new Uint8Array(body)) {
      encoded += `%${hex[byte >> 4]}${hex[byte & 15]}`
    }
    return JSON.parse(decodeURIComponent(encoded)) as unknown
  }
  catch {
    return undefined
  }
}

export function parseCandidateDtoV1(body: ArrayBuffer): CandidateDtoV1 | undefined {
  const data = readCandidateJson(body)
  if (!record(data) || data.version !== 1 || !token(data.snapshotVersion)
    || !integer(data.asOfMs, 0) || !integer(data.expiresAtMs, data.asOfMs + 1)
    || !Array.isArray(data.candidates) || data.candidates.length < 1 || data.candidates.length > MAX_BATCH_CANDIDATES) {
    return
  }
  // 下载源与 candidates 同级：缺失或形状不合法即整批拒绝，不做「旧响应没有就退回候选」的兼容。
  const download = downloadSource(data.download)
  if (!download) {
    return
  }
  const candidates: RoundCandidate[] = []
  const ids = new Set<string>()
  const destinations = new Set<string>()
  for (const node of data.candidates as unknown[]) {
    const candidate = readNode(node, data.expiresAtMs, download.source)
    if (!candidate) {
      return
    }
    // 同一接收主机和实际端口不因路径或显式默认端口不同而获得第二个探测名额。
    const destination = `${candidate.socket.hostname}:${candidate.socket.effectivePort}`
    if (ids.has(candidate.id) || destinations.has(destination)) {
      return
    }
    ids.add(candidate.id)
    destinations.add(destination)
    Object.freeze(candidate.socket)
    Object.freeze(candidate.budget)
    if (candidate.control.kind === 'https-request') {
      Object.freeze(candidate.control.endpoint)
    }
    Object.freeze(candidate.control)
    candidates.push(Object.freeze(candidate))
  }
  return { snapshotVersion: data.snapshotVersion, asOfMs: data.asOfMs, expiresAtMs: data.expiresAtMs, download: Object.freeze(download), candidates }
}

export function matchesCandidateDomains(
  candidate: RoundCandidate,
  domains: { readonly requestdomain: readonly string[], readonly wsrequestdomain: readonly string[] },
): boolean {
  if (!domains.wsrequestdomain.includes(`wss://${candidate.socket.hostname}`)) {
    return false
  }
  if (candidate.control.kind === 'socket') {
    return true
  }
  const origin = /^https:\/\/[^/]+/i.exec(candidate.control.endpoint.url)?.[0]
  return origin !== undefined && domains.requestdomain.includes(origin.toLowerCase())
}
