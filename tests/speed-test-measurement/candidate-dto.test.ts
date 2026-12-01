/* eslint-disable test/no-import-node-test -- 沿用仓库现有 Node 测试运行器。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCandidateDtoV1 } from '../../src/platform/speed-test/candidate-dto-v1.ts'
import { HOST, PORT } from './fixture.ts'

// Hub T2 投影的候选机读形状；这里不引用 Hub 代码，只按字段名手动构造。
function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fixture-site-a',
    label: '合成站 A',
    operator: null,
    province: null,
    city: null,
    adapterId: 'speedtest-cn-v2',
    expiresAtMs: 61_000,
    socketUrl: `wss://${HOST}:${PORT}/ws`,
    downloadUrl: `https://${HOST}:${PORT}/download`,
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

function envelope(node: Record<string, unknown>) {
  return {
    version: 1,
    snapshotVersion: 'fixture-release-1',
    asOfMs: 1000,
    expiresAtMs: 61_000,
    candidates: [node],
  }
}

test('downloadUrl/uploadUrl 成对出现时解析为吞吐端点', () => {
  const parsed = parse(envelope(candidate()))!
  assert.ok(parsed)
  const [node] = parsed.candidates
  assert.equal(node.download?.url, `https://${HOST}:${PORT}/download`)
  assert.equal(node.upload?.url, `https://${HOST}:${PORT}/upload`)
  assert.equal(node.download?.hostname, HOST)
  assert.equal(node.download?.explicitPort, PORT)
})

test('旧候选缺少两个吞吐端点时仍可解析，但不具备吞吐能力', () => {
  const parsed = parse(envelope(candidate({ downloadUrl: undefined, uploadUrl: undefined })))!
  assert.ok(parsed)
  assert.equal(parsed.candidates[0].download, undefined)
  assert.equal(parsed.candidates[0].upload, undefined)
  assert.equal(parsed.candidates[0].download, parsed.candidates[0].upload)
})

test('只给一侧、非 https、不同主机或端口不同形态的吞吐端点整条拒绝', () => {
  for (const node of [
    candidate({ uploadUrl: undefined }),
    candidate({ downloadUrl: undefined }),
    candidate({ downloadUrl: `http://${HOST}:${PORT}/download` }),
    candidate({ downloadUrl: `wss://${HOST}:${PORT}/download` }),
    candidate({ uploadUrl: `https://other.example.invalid:${PORT}/upload` }),
    candidate({ downloadUrl: `https://${HOST}:${PORT}/download?size=1` }),
    candidate({ downloadUrl: `https://${HOST}:${PORT}download` }),
    candidate({ downloadUrl: `https://user@${HOST}:${PORT}/download` }),
    candidate({ downloadUrl: 42 }),
    candidate({ uploadUrl: null }),
  ]) {
    assert.equal(parse(envelope(node)), undefined, JSON.stringify(node))
  }
})

test('吞吐端点不改变同主机去重规则：同主机同端口仍只允许一个探测名额', () => {
  const twin = candidate({ id: 'fixture-site-b', socketUrl: `wss://${HOST}:${PORT}/other` })
  assert.equal(parse({ ...envelope(candidate()), candidates: [candidate(), twin] }), undefined)
})
