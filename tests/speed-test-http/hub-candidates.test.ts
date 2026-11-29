/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHubCandidateSource } from '../../src/platform/speed-test/hub-candidates.ts'
import { CONTEXT, harness, textBytes } from './fixture.ts'
import { FIRST_NODE, HUB_APP, HUB_ORIGIN, HUB_ROUTE, hubFixture, hubNode, jsonFixture, SECOND_NODE } from './hub-fixture.ts'

const first = hubNode(FIRST_NODE, 'speedtest-cn:fixture-a', '教育网')
const second = hubNode(SECOND_NODE, 'speedtest-cn:fixture-b')

function setup() {
  const host = harness()
  const source = createHubCandidateSource(host.deps, HUB_ORIGIN, HUB_APP)
  function respond(value: unknown, status = 200, headers?: Record<string, string>) {
    const call = host.calls.at(-1)!
    const body = jsonFixture(value, headers)
    call.headers(body.headers, status)
    call.success(body.data, body.headers, status)
  }
  return { ...host, begin: () => source.fetchCandidates('wifi', false, CONTEXT), respond }
}

function kind(value: string) {
  return (error: unknown) => typeof error === 'object' && error !== null && 'kind' in error && error.kind === value
}

test('候选拒绝错误协议、跨源、非原路径、查询、片段、用户信息、IP 字面量，保留其余顺序', async () => {
  const host = setup()
  for (const upload_url of [
    'http://a.example.invalid:8080/upload',
    'https://a.example.invalid/upload',
    'https://another.example.invalid:8080/upload',
    `${FIRST_NODE}/upload#`,
    `${FIRST_NODE}/upload?size=10`,
    `${FIRST_NODE}/%75pload`,
    `${FIRST_NODE}/malicious/../upload`,
    `${FIRST_NODE}/\\upload`,
    ` ${FIRST_NODE}/upload`,
    'https://user@a.example.invalid:8080/upload',
    'https://127.0.0.1/upload',
    'https://[::1]/upload',
    'https://0x7f000001/upload',
  ]) {
    const request = host.begin()
    host.respond(hubFixture({ ...first, upload_url }, second))
    assert.deepEqual((await request.promise).map(candidate => candidate.nodeId), [second.id], upload_url)
  }
  for (const origin of ['https://127.0.0.1', 'https://[::1]', 'https://0x7f000001', 'https://127.0.0.0x1']) {
    const request = host.begin()
    host.respond(hubFixture(hubNode(origin, first.id)))
    await assert.rejects(request.promise, kind('no-node'))
  }
  assert.ok(host.calls.every(call => call.options.url === `${HUB_ROUTE}?network_type=wifi`))
})

test('只消费固定信封和七字段，拒收重复 ID、规范化后重复探测地址以及超额正文', async () => {
  const host = setup()
  for (const input of [
    hubFixture(first, { ...second, id: first.id }),
    hubFixture(second, hubNode('https://B.example.invalid:443', first.id)),
    hubFixture(),
    hubFixture(first, first, first, first),
    { ...hubFixture(first), snapshot_version: '' },
    { ...hubFixture(first), user_region: 'fixture' },
    { ...hubFixture(first), snapshot_version: 'v'.repeat(16 * 1024) },
  ]) {
    const request = host.begin()
    host.respond(input)
    await assert.rejects(request.promise, kind('protocol'))
  }
  const request = host.begin()
  host.respond({ ...hubFixture(), candidates: [{ ...first, protocol: 'other' }] })
  await assert.rejects(request.promise, kind('no-node'))
  assert.equal(host.calls.length, 8)
  assert.equal(host.calls[6].aborts, 1)
})

test('HTTP 错误按状态加 code 映射，Retry-After 秒数内主动点击也不发送', async () => {
  const host = setup()
  for (const [status, code, reason] of [
    [404, 'not_found', 'unconfigured'],
    [422, 'invalid_input', 'http'],
    [503, 'service_unavailable', 'no-node'],
    [503, 'not_found', 'protocol'],
    [429, 'too_many_requests', 'rate-limited'],
  ] as const) {
    const request = host.begin()
    host.respond({ code, message: 'fixture', details: null }, status, status === 429 ? { 'Retry-After': '2' } : undefined)
    await assert.rejects(request.promise, kind(reason))
  }
  await assert.rejects(host.begin().promise, kind('rate-limited'))
  host.advance(1999)
  await assert.rejects(host.begin().promise, kind('rate-limited'))
  assert.equal(host.calls.length, 5)
  host.advance(1)
  assert.equal(host.calls.length, 5)
  const retry = host.begin()
  host.respond(hubFixture(first, second))
  assert.deepEqual((await retry.promise).map(candidate => candidate.nodeId), [first.id, second.id])

  const blocked = host.begin()
  host.respond({ code: 'too_many_requests', message: 'fixture', details: null }, 429, { 'Retry-After': '-1' })
  await assert.rejects(blocked.promise, kind('rate-limited'))
  const allowed = host.begin()
  host.respond(hubFixture(first))
  assert.equal((await allowed.promise).length, 1)
})

test('Hub 无长度头时仍按实际正文上限验收，不放宽节点字节校验', async () => {
  const host = setup()
  const chunked = { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }
  const accepted = host.begin()
  host.calls[0].headers(chunked, 200)
  host.calls[0].success(jsonFixture(hubFixture(first)).data, chunked)
  assert.equal((await accepted.promise).length, 1)
  const oversized = host.begin()
  host.calls[1].success(new ArrayBuffer(16 * 1024 + 1), chunked)
  await assert.rejects(oversized.promise, kind('protocol'))
  assert.equal(host.calls[1].aborts, 1)
})

test('候选请求超时、跳转和畸形正文都不会返回节点，旧回调不能设置限流', async () => {
  const host = setup()
  const redirected = host.begin()
  host.calls[0].headers({ Location: 'https://redirect.example.invalid' }, 302)
  await assert.rejects(redirected.promise, kind('http'))
  assert.equal(host.calls[0].aborts, 1)
  const timedOut = host.begin()
  host.advance(CONTEXT.timeoutMs)
  await assert.rejects(timedOut.promise, kind('timeout'))
  host.respond({ code: 'too_many_requests', message: 'fixture', details: null }, 429, { 'Retry-After': '60' })
  const malformed = host.begin()
  const { headers } = jsonFixture(0)
  host.calls[2].success(textBytes('{'), headers)
  await assert.rejects(malformed.promise, kind('protocol'))
  assert.equal(host.calls.length, 3)
  assert.ok(host.calls.every(call => call.aborts === 1 && !call.hasHeaderListener))
})
