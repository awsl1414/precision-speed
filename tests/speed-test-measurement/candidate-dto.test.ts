import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCandidateDtoV1 } from '../../src/platform/speed-test/candidate-dto-v1.ts'
import { HOST, PORT } from './fixture.ts'

// Hub 投影的候选机读形状：下载源与 candidates 同级，候选上不再有 downloadUrl。
const DOWNLOAD = 'https://files.example.invalid/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso'
// 直链地址由部署方配置，落在哪台主机都行：协议只由 `source` 决定，不看主机名。
const OTHER_DIRECT_DOWNLOAD = 'https://static.example.invalid/2026/ios/firmware/ios.ipsw'

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fixture-site-a',
    label: '合成站 A',
    operator: null,
    province: null,
    city: null,
    adapterId: 'speedtest-cn-v3',
    expiresAtMs: 61_000,
    socketUrl: `wss://${HOST}:${PORT}/ws`,
    uploadUrl: `https://${HOST}:${PORT}/upload`,
    control: { kind: 'socket' },
    budget: {
      selectionMaxMs: 1200,
      selectionMaxRequests: 1,
      downloadMaxMs: 6000,
      uploadMaxMs: 6000,
      downloadMaxBytes: 65536,
      uploadMaxBytes: 65536,
      totalMaxBytes: 131072,
    },
    ...overrides,
  }
}

function body(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer
}

function parse(value: unknown) {
  return parseCandidateDtoV1(body(value))
}

// 批次级字段用对象传入：显式传 { download: undefined } 表示「响应里没有 download」，
// 由 JSON 序列化丢掉该键，不会落回默认值。
function envelope(node: Record<string, unknown>, batch: Record<string, unknown> = { download: { url: DOWNLOAD, source: 'direct' } }) {
  return {
    version: 1,
    snapshotVersion: 'fixture-release-1',
    asOfMs: 1000,
    expiresAtMs: 61_000,
    ...batch,
    candidates: [node],
  }
}

test('批次级 download 解析为来源；直链带地址，节点不带', () => {
  const parsed = parse(envelope(candidate()))!
  assert.ok(parsed)
  assert.equal(parsed.download.url, DOWNLOAD)
  assert.equal(parsed.download.source, 'direct')
  assert.equal(parsed.download.hostname, 'files.example.invalid')
  assert.equal(parsed.download.explicitPort, null)
  assert.equal(parsed.download.effectivePort, 443)
  // 直链模式下候选不带下行地址：整轮量同一个部署方配置的文件。
  assert.equal(parsed.candidates[0].upload?.url, `https://${HOST}:${PORT}/upload`)
  assert.equal('download' in parsed.candidates[0], false)

  // 直链落在另一台主机上同样被接受：校验只看 `source` 与 URL 形状，不靠主机名猜协议。
  const other = parse(envelope(candidate(), { download: { url: OTHER_DIRECT_DOWNLOAD, source: 'direct' } }))!
  assert.ok(other)
  assert.equal(other.download.url, OTHER_DIRECT_DOWNLOAD)
  assert.equal(other.download.source, 'direct')
  assert.equal(other.download.hostname, 'static.example.invalid')
  assert.equal(other.candidates.length, 1)
})

test('节点模式：批次级只有来源，每条候选必带自己的 downloadUrl', () => {
  const nodeBatch = { download: { source: 'node' } }
  const withAddress = parse(envelope(
    candidate({ downloadUrl: `https://${HOST}:${PORT}/download` }),
    nodeBatch,
  ))!
  assert.ok(withAddress)
  // 节点模式下响应级没有地址：下行地址逐条候选给出。
  assert.equal(withAddress.download.url, undefined)
  assert.equal(withAddress.download.source, 'node')
  assert.equal(withAddress.candidates[0].download?.url, `https://${HOST}:${PORT}/download`)
  assert.equal(withAddress.candidates[0].download?.source, 'node')

  // 节点模式下候选缺地址就是整批拒绝：没有回退到批次级的第二条路径。
  assert.equal(parse(envelope(candidate(), nodeBatch)), undefined)
  // 节点模式的批次级不得再发一份地址，否则客户端会面对两条路径。
  assert.equal(parse(envelope(
    candidate({ downloadUrl: `https://${HOST}:${PORT}/download` }),
    { download: { url: `https://${HOST}:${PORT}/download`, source: 'node' } },
  )), undefined)
  // 直链模式下候选带地址同样拒绝：两种模式各只有一条路径。
  assert.equal(parse(envelope(candidate({ downloadUrl: `https://${HOST}:${PORT}/download` }))), undefined)
})

test('下载源缺失、非 https、带 query/fragment 或不是文件路径时整批拒绝', () => {
  for (const download of [
    undefined,
    null,
    42,
    'https://files.example.invalid/x.iso',
    {},
    { url: 42, source: 'direct' },
    { url: `http://files.example.invalid/x.iso`, source: 'direct' },
    { url: `wss://files.example.invalid/x.iso`, source: 'direct' },
    // 直链本身是稳定资源：带查询串或片段说明它不是预期的那份文件。
    { url: `https://files.example.invalid/x.iso?size=1`, source: 'direct' },
    { url: `https://files.example.invalid/x.iso#part`, source: 'direct' },
    { url: `https://user@files.example.invalid/x.iso`, source: 'direct' },
    // 裸 origin 与根路径不构成一次下载。
    { url: 'https://files.example.invalid', source: 'direct' },
    { url: 'https://files.example.invalid/', source: 'direct' },
    { url: `https://files.example.invalid:0/x.iso`, source: 'direct' },
    // 来源字缺失、大小写不符、白名单外或旧供应商取值都说明发布方与契约不一致：
    // 客户端无法判断走哪条协议，只认 `direct` 与 `node` 两个精确值。
    { url: DOWNLOAD },
    { url: DOWNLOAD, source: 'DIRECT' },
    { url: DOWNLOAD, source: 'NODE' },
    { url: DOWNLOAD, source: 'mirror' },
    { url: DOWNLOAD, source: 'unknown' },
    { url: DOWNLOAD, source: 'TUNA' },
    { url: DOWNLOAD, source: 'APPLE' },
    { url: DOWNLOAD, source: 'tuna' },
    { url: DOWNLOAD, source: 'apple' },
    { url: DOWNLOAD, source: null },
    // 契约只给 url 与 source 两个键；夹带其它键说明发布方与契约不一致。
    { url: DOWNLOAD, source: 'direct', sha256: 'x' },
  ]) {
    assert.equal(parse(envelope(candidate(), { download })), undefined, String(JSON.stringify(download)))
  }
})

test('候选上行端点仍按旧规则可选', () => {
  const noUpload = parse(envelope(candidate({ uploadUrl: undefined })))!
  assert.ok(noUpload)
  assert.equal(noUpload.candidates[0].upload, undefined)
})

// DTO 只核形状与主机；端口是否与 socket 一致由适配器的同源检查（`hasSameAuthority`）判，
// 见 tests/speed-test-measurement/adapter.test.ts 的 authorize 用例。
test('上传端点非 https、换主机或不是固定形状时整条候选拒绝', () => {
  for (const node of [
    candidate({ uploadUrl: `http://${HOST}:${PORT}/upload` }),
    candidate({ uploadUrl: `wss://${HOST}:${PORT}/upload` }),
    candidate({ uploadUrl: `https://other.example.invalid:${PORT}/upload` }),
    candidate({ uploadUrl: `https://${HOST}:${PORT}/upload?size=1` }),
    candidate({ uploadUrl: `https://${HOST}:${PORT}upload` }),
    candidate({ uploadUrl: `https://user@${HOST}:${PORT}/upload` }),
    candidate({ uploadUrl: 42 }),
    candidate({ uploadUrl: null }),
  ]) {
    assert.equal(parse(envelope(node)), undefined, JSON.stringify(node))
  }
})

test('候选仍按 socket 主机与端口去重：同主机同端口只允许一个探测名额', () => {
  const twin = candidate({ id: 'fixture-site-b', socketUrl: `wss://${HOST}:${PORT}/other` })
  assert.equal(parse({ ...envelope(candidate()), candidates: [candidate(), twin] }), undefined)
})

// Hub 按 settings.products.precision_speed.budget 下发预算，契约默认每方向 10 秒、下载 10 GB、
// 上传 1 GB。客户端只校验宿主可观测的上下界，不写死这组默认值。
const HUB_DEFAULT_BUDGET = {
  selectionMaxMs: 1200,
  selectionMaxRequests: 1,
  downloadMaxMs: 10_000,
  uploadMaxMs: 10_000,
  downloadMaxBytes: 10_000_000_000,
  uploadMaxBytes: 1_000_000_000,
  totalMaxBytes: 11_000_000_000,
}

test('预算接受 Hub 默认的 10 秒 / 10 GB / 1 GB，并保留原值不做截断', () => {
  const parsed = parse(envelope(candidate({ budget: HUB_DEFAULT_BUDGET })))
  assert.ok(parsed)
  assert.deepEqual(parsed.candidates[0].budget, HUB_DEFAULT_BUDGET)
})

test('预算接受上界内的其它 Hub 配置，超出上界整条拒绝而不是截断', () => {
  const inRange = { ...HUB_DEFAULT_BUDGET, downloadMaxMs: 60_000, uploadMaxMs: 1, totalMaxBytes: 11_000_000_000 }
  assert.ok(parse(envelope(candidate({ budget: inRange }))))

  for (const budget of [
    { ...HUB_DEFAULT_BUDGET, downloadMaxMs: 60_001 },
    { ...HUB_DEFAULT_BUDGET, uploadMaxMs: 0 },
    { ...HUB_DEFAULT_BUDGET, downloadMaxMs: 10_000.5 },
    { ...HUB_DEFAULT_BUDGET, totalMaxBytes: 11_000_000_001 },
    { ...HUB_DEFAULT_BUDGET, totalMaxBytes: 1_073_741_824, downloadMaxBytes: 1_073_741_825 },
    { ...HUB_DEFAULT_BUDGET, uploadMaxBytes: 1_000_000_001, totalMaxBytes: 1_000_000_000 },
    { ...HUB_DEFAULT_BUDGET, uploadMaxBytes: 0 },
    { ...HUB_DEFAULT_BUDGET, selectionMaxRequests: 2 },
  ]) {
    assert.equal(parse(envelope(candidate({ budget }))), undefined, JSON.stringify(budget))
  }
})
