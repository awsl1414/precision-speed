import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_BATCH_CANDIDATES,
  MAX_PROBED_CANDIDATES,
  MAX_PROBED_CANDIDATES_WEAK,
  probeCandidateLimit,
} from '../../src/features/speed-test/candidate-round-contract.ts'
import { CANDIDATE_BODY_MAX_BYTES, parseCandidateDtoV1 } from '../../src/platform/speed-test/candidate-dto-v1.ts'

/*
 * 接收条数与探测并发数不是同一个概念，本文件分别钉住两者：
 * - 接收上界由 Hub 契约决定（T109 起下发全部合格节点，最多 6 条），客户端只做上界校验；
 * - 探测并发由宿主建连能力决定，小于接收上界，见 `probeCandidateLimit`。
 * 这里手工构造候选，不依赖对账夹具，因此无夹具环境下也会真实执行。
 */
const asOfMs = 1_700_000_000_000
const expiresAtMs = asOfMs + 30_000

const budget = {
  selectionMaxMs: 1_200,
  selectionMaxRequests: 1,
  downloadMaxMs: 10_000,
  uploadMaxMs: 10_000,
  downloadMaxBytes: 10_000_000_000,
  uploadMaxBytes: 1_000_000_000,
  totalMaxBytes: 11_000_000_000,
} as const

function node(index: number) {
  const host = `node-${String(index).padStart(2, '0')}.example.invalid`
  return {
    id: `node-${index}`,
    label: `江苏南京联通 ${index}`,
    operator: '联通',
    province: '江苏',
    city: '南京',
    adapterId: 'speedtest-cn-v3',
    expiresAtMs,
    socketUrl: `wss://${host}/ws`,
    control: { kind: 'socket' },
    uploadUrl: `https://${host}/upload`,
    budget,
  }
}

// 下载源与 candidates 同级：一个批次只有一个下载源，不再挂在每条候选上。
// `source` 显式标出协议族（这里取镜像），客户端按它分派测量协议。
const download = { url: 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso', source: 'tuna' }

function response(count: number) {
  return {
    version: 1,
    snapshotVersion: 'snap-1',
    asOfMs,
    expiresAtMs,
    download,
    candidates: Array.from({ length: count }, (_, index) => node(index)),
  }
}

function bytes(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value))
}

function parse(value: unknown) {
  return parseCandidateDtoV1(bytes(value).buffer as ArrayBuffer)
}

test('候选批次按契约接收 1–6 条，四条与六条都原样保留顺序', () => {
  assert.equal(MAX_BATCH_CANDIDATES, 6)
  for (const count of [1, 2, 3, 4, 6]) {
    const dto = parse(response(count))
    assert.ok(dto, `${count} 条应被接受`)
    assert.equal(dto.candidates.length, count)
    assert.deepEqual(dto.candidates.map(candidate => candidate.id), Array.from({ length: count }, (_, index) => `node-${index}`))
  }
})

test('超过接收上界的批次整批拒绝，不截断到前六条', () => {
  const rejected = parse(response(MAX_BATCH_CANDIDATES + 1))
  assert.equal(rejected, undefined)
})

test('六条带吞吐端点的候选仍小于候选体字节上限', () => {
  const body = bytes(response(MAX_BATCH_CANDIDATES))
  assert.ok(body.byteLength < CANDIDATE_BODY_MAX_BYTES, `${body.byteLength} 字节应小于 ${CANDIDATE_BODY_MAX_BYTES}`)
  assert.equal(parseCandidateDtoV1(body.buffer as ArrayBuffer)?.candidates.length, MAX_BATCH_CANDIDATES)
})

test('探测并发上限独立于接收上界：普通五条、弱网两条', () => {
  assert.equal(MAX_PROBED_CANDIDATES, 5)
  assert.equal(MAX_PROBED_CANDIDATES_WEAK, 2)
  assert.equal(probeCandidateLimit(false), MAX_PROBED_CANDIDATES)
  assert.equal(probeCandidateLimit(true), MAX_PROBED_CANDIDATES_WEAK)
  assert.ok(MAX_PROBED_CANDIDATES < MAX_BATCH_CANDIDATES)
})
